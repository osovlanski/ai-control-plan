/**
 * qcq-06 S3: the advisory parent estimate (`GET /api/tasks/:id/estimate/breakdown`).
 *
 * Read-only gathering for core's pure `estimateParent`. For a parent it reads the children (the S1
 * link), each child's `run-estimate/1` answer exactly as `GET /api/tasks/:id/estimate` serves it,
 * the children's declared order (K4 dependency waits) and the durable history of ended tasks (runs,
 * handoff rows, Harness origin, verification timings). Nothing here writes, dispatches, defers or
 * budgets anything, and no dispatch, scheduler, approval or Autopilot path reads the result.
 */
import {
  isTerminal, estimateParent,
  type ChildActual, type HistoricalTask, type HistoricalTaskRun, type HistoricalVerificationRun, type ParentChildInput, type ParentEstimate, type TaskState,
} from "@agent-plane/core";
import type { Db } from "../db/index.js";
import type { RunEstimates } from "./run-estimate.js";
import type { SubtaskService } from "./subtasks.js";
import { taskKindOf } from "./telemetry.js";

/** Most recent ended tasks read as overhead history. The pure core keeps the 50 most recent per cohort. */
const HISTORY_TASKS = 300;

interface TaskRowLite {
  id: string; goal: string; state: TaskState; mode: "single" | "compare" | "race";
  task_kind: string | null; classifier_version: number | null;
}

export class ParentEstimates {
  constructor(private readonly d: { db: Db; subtasks: SubtaskService; runEstimates: RunEstimates; now: () => Date }) {}

  /** Undefined for an unknown task. A task with no children answers with an empty, all-null estimate. */
  forParent(parentId: string): ParentEstimate | undefined {
    const parent = this.d.db.prepare("SELECT id FROM tasks WHERE id = ?").get(parentId);
    if (!parent) return undefined;
    const asOf = this.d.now().toISOString();
    const childIds = this.d.subtasks.childIds(parentId);
    const children = childIds.map((id) => this.child(id));
    return estimateParent(children, this.history(), { asOf, parentTaskId: parentId });
  }

  private child(taskId: string): ParentChildInput {
    const row = this.d.db.prepare("SELECT id, goal, state, mode, task_kind, classifier_version FROM tasks WHERE id = ?").get(taskId) as TaskRowLite;
    // The same figure the child's own estimate route serves. A failure to produce one is a gap, not a zero.
    let estimate: ParentChildInput["estimate"] = null;
    let assistantId: string | null = null;
    try {
      const e = this.d.runEstimates.forTask(taskId);
      estimate = e?.estimate ?? null;
      assistantId = e?.routing.chosen ?? e?.estimate.subject.assistantId ?? null;
    } catch {
      estimate = null;
    }
    const runs = this.d.db.prepare("SELECT id, assistant_id, execution_request_id, ended_at FROM runs WHERE task_id = ? ORDER BY started_at, rowid").all(taskId) as
      Array<{ id: string; assistant_id: string; execution_request_id: string | null; ended_at: string | null }>;
    const last = runs[runs.length - 1];
    return {
      taskId, state: row.state,
      assistantId: runs[0]?.assistant_id ?? assistantId,
      taskKind: taskKindOf(row),
      // A Harness run carries an execution request; a legacy run does not. No run yet: not decided.
      harness: last ? last.execution_request_id !== null : null,
      dependsOn: this.dependsOn(taskId),
      estimate,
      actual: isTerminal(row.state) ? this.actual(runs.map((r) => r.id)) : null,
    };
  }

  /** The order a child declared, from any of its dependency waits (a consumed wait still records it). */
  private dependsOn(taskId: string): string[] {
    const rows = this.d.db.prepare("SELECT depends_on FROM wait_conditions WHERE task_id = ? AND kind = 'dependency' ORDER BY generation").all(taskId) as Array<{ depends_on: string }>;
    const ids = new Set<string>();
    for (const r of rows) {
      try { for (const id of JSON.parse(r.depends_on) as unknown[]) if (typeof id === "string") ids.add(id); } catch { /* an unreadable list declares nothing */ }
    }
    return [...ids];
  }

  /** What an ended child's runs recorded, read back from their own records (never copied). Null while any run is live. */
  private actual(runIds: readonly string[]): ChildActual | null {
    if (!runIds.length) return null;
    const ended = this.d.runEstimates.history(runIds.length, runIds);
    if (ended.length !== runIds.length) return null;
    const duration = ended.reduce((a, r) => a + Math.max(0, Date.parse(r.endedAt) - Date.parse(r.startedAt)), 0);
    const withTokens = ended.filter((r) => r.tokens !== null);
    const tokens = withTokens.length === ended.length
      ? { input: ended.reduce((a, r) => a + r.tokens!.input, 0), output: ended.reduce((a, r) => a + r.tokens!.output, 0) }
      : null;
    const costed = ended.filter((r) => r.costUsd !== null);
    const methods = new Set(ended.map((r) => r.costMethod));
    return {
      durationMs: Number.isFinite(duration) ? duration : null,
      tokens,
      costUsd: costed.length === ended.length ? ended.reduce((a, r) => a + r.costUsd!, 0) : null,
      costMethod: methods.size === 1 ? [...methods][0]! : methods.has("unknown") ? "unknown" : "estimated",
    };
  }

  /** Ended single-mode tasks, newest first, each with its ordered runs, handoff triggers, Harness origin and verification timings. */
  private history(): HistoricalTask[] {
    const db = this.d.db;
    const tasks = db.prepare(
      `SELECT t.id, t.goal, t.mode, t.task_kind, t.classifier_version FROM tasks t
        WHERE t.mode = 'single'
          AND EXISTS (SELECT 1 FROM runs r WHERE r.task_id = t.id)
          AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.task_id = t.id AND r.ended_at IS NULL)
        ORDER BY (SELECT MAX(r.ended_at) FROM runs r WHERE r.task_id = t.id) DESC, t.rowid DESC LIMIT ?`,
    ).all(HISTORY_TASKS) as Array<Omit<TaskRowLite, "state">>;
    if (!tasks.length) return [];
    const marks = tasks.map(() => "?").join(",");
    const runRows = db.prepare(
      `SELECT r.id, r.task_id, r.assistant_id, r.state, r.started_at, r.ended_at,
              json_extract(er.origin, '$.kind') AS origin_kind,
              (SELECT h.trigger FROM handoffs h WHERE h.to_run_id = r.id ORDER BY h.at, h.rowid LIMIT 1) AS handoff_trigger
         FROM runs r LEFT JOIN execution_requests er ON er.id = r.execution_request_id
        WHERE r.task_id IN (${marks}) ORDER BY r.started_at, r.rowid`,
    ).all(...tasks.map((t) => t.id)) as Array<{
      id: string; task_id: string; assistant_id: string; state: string; started_at: string; ended_at: string | null;
      origin_kind: string | null; handoff_trigger: string | null;
    }>;
    // Settled tokens and cost per run, from the same accounting the run estimate reads.
    const settled = new Map(this.d.runEstimates.history(runRows.length, runRows.map((r) => r.id)).map((h) => [h.runId, h]));
    const verifications = db.prepare(
      `SELECT v.id, v.session_id, v.state, v.claimed_at, v.updated_at FROM verification_runs v
        WHERE v.session_id IN (${runRows.map(() => "?").join(",")}) ORDER BY v.created_at, v.rowid`,
    ).all(...runRows.map((r) => r.id)) as Array<{ id: string; session_id: string; state: HistoricalVerificationRun["state"]; claimed_at: string | null; updated_at: string }>;
    const taskOfRun = new Map(runRows.map((r) => [r.id, r.task_id]));
    const byTask = new Map<string, { runs: HistoricalTaskRun[]; verifications: HistoricalVerificationRun[]; assistantId: string }>();
    for (const r of runRows) {
      const s = settled.get(r.id);
      const bucket = byTask.get(r.task_id) ?? { runs: [], verifications: [], assistantId: r.assistant_id };
      bucket.runs.push({
        runId: r.id, state: r.state, startedAt: r.started_at, endedAt: r.ended_at,
        tokens: s?.tokens ?? null, costUsd: s?.costUsd ?? null,
        originKind: r.origin_kind === "fresh" || r.origin_kind === "resume" || r.origin_kind === "handoff" ? r.origin_kind : null,
        handoffTrigger: r.handoff_trigger,
      });
      byTask.set(r.task_id, bucket);
    }
    for (const v of verifications) {
      const taskId = taskOfRun.get(v.session_id);
      if (taskId) byTask.get(taskId)?.verifications.push({ id: v.id, state: v.state, claimedAt: v.claimed_at, updatedAt: v.updated_at });
    }
    return tasks.flatMap((t) => {
      const b = byTask.get(t.id);
      return b ? [{
        taskId: t.id, assistantId: b.assistantId, taskKind: taskKindOf(t), mode: t.mode,
        runs: b.runs, verificationRuns: b.verifications,
      }] : [];
    });
  }
}
