/**
 * How `models.clearTaskRule` is doing, read from the stored runs: which clear missions it started on the lighter
 * model, and which of them needed the stronger one. Nothing is kept beside those records, so a restart, or
 * turning the setting off and on, resets nothing. Only the current rule version counts.
 *
 * A mission needed the stronger model when a required check ran on its first try and failed, or when a completed
 * review of it found a blocking problem. A check that could not run says nothing about the model.
 */
import { TASK_CLEAR_VERSION } from "@agent-plane/core";
import type { ResolvedConfig } from "../config.js";
import type { Db } from "../db/index.js";
import type { Registry } from "./registry.js";
import { harnessIdOf } from "./router.js";

/** The rule is judged on its first ten missions, and stops when more than three of them needed the stronger model. */
export const TRIAL_MISSIONS = 10;
export const MAX_MOVED_UP = 3;

type FailedCheck = { name: string; summary: string };
type Severity = "blocking" | "major" | "minor";
interface TrialReview { assistantId: string; state: string; findings: Record<Severity, number> | null }
export interface TrialMission { taskId: string; state: string; movedUp: Array<"checks-failed" | "review-blocking">; reviews: TrialReview[] }
export interface ClearTrial {
  /** Every mission the rule started, the oldest first. The first `TRIAL_MISSIONS` decide whether it stops. */
  missions: TrialMission[];
  stopped: boolean;
}

/** A run with the routing decision it was launched on, joined as the task page joins it. */
const RUNS = `SELECT r.id, r.task_id AS taskId, r.assistant_id AS assistantId, r.model_requested AS model, r.model_requested_source AS source,
    json_extract(rd.explanation, '$.taskClear.version') AS version, json_extract(rd.explanation, '$.taskClear.choice.step') AS step,
    (SELECT v.evaluation FROM verification_runs v WHERE v.session_id = r.id AND v.state = 'completed' ORDER BY v.rowid DESC LIMIT 1) AS evaluation
  FROM runs r
  LEFT JOIN execution_requests req ON req.id = r.execution_request_id
  LEFT JOIN execution_attempts ea ON ea.session_id = r.id
  LEFT JOIN dispatches d ON d.dispatch_id = r.dispatch_id
  LEFT JOIN routing_decisions rd ON rd.id = COALESCE(NULLIF(CAST(req.routing_decision_ref AS INTEGER), 0), ea.routing_decision_id, d.routing_decision_id)
    AND rd.task_id = r.task_id AND rd.chosen_assistant_id = r.assistant_id`;
interface RunRow { id: string; taskId: string; assistantId: string; model: string | null; source: string | null; version: string | null; step: string | null; evaluation: string | null }

/** The required checks that ran and failed. A blocked or skipped one is not here. */
function failedChecks(evaluation: string | null): FailedCheck[] {
  const { checks } = JSON.parse(evaluation ?? "{}") as { checks?: Array<{ name?: string; status?: string; passed?: boolean; required?: boolean; summary?: string }> };
  return (checks ?? []).filter((c) => c.required !== false && (c.status ?? (c.passed === false ? "failed" : undefined)) === "failed")
    .map((c) => ({ name: c.name ?? "check", summary: c.summary ?? "" }));
}
const isFirstTry = (run: RunRow): boolean => run.source === "task-clear" && run.step === "first";

/** The first try on the lighter model whose work the checks refused, while no later run of the task was refused too. */
export function failedFirstTry(db: Db, taskId: string): { runId: string; assistantId: string; model: string; checks: FailedCheck[] } | undefined {
  const runs = db.prepare(`${RUNS} WHERE r.task_id = ? ORDER BY r.rowid`).all(taskId) as RunRow[];
  const last = runs.map((run) => ({ run, checks: failedChecks(run.evaluation) })).filter(({ checks }) => checks.length > 0).at(-1);
  return last && isFirstTry(last.run) ? { runId: last.run.id, assistantId: last.run.assistantId, model: last.run.model ?? "the lighter model", checks: last.checks } : undefined;
}

export function clearTrial(db: Db): ClearTrial {
  const runs = (db.prepare(`${RUNS} WHERE r.model_requested_source = 'task-clear' ORDER BY r.rowid`).all() as RunRow[])
    .filter((run) => isFirstTry(run) && run.version === TASK_CLEAR_VERSION);
  const reviewsOf = db.prepare(`SELECT COALESCE((SELECT assistant_id FROM runs WHERE task_id = v.review_task_id ORDER BY rowid DESC LIMIT 1), v.requested_assistant_id) AS assistantId,
      v.state, v.report_json AS report FROM task_reviews v WHERE v.target_task_id = ? ORDER BY v.round`);
  const stateOf = db.prepare("SELECT state FROM tasks WHERE id = ?");
  const missions = [...new Set(runs.map((run) => run.taskId))].map((taskId): TrialMission => {
    const reviews = (reviewsOf.all(taskId) as Array<{ assistantId: string; state: string; report: string | null }>).map(({ assistantId, state, report }) => {
      if (report === null) return { assistantId, state, findings: null };
      const findings: Record<Severity, number> = { blocking: 0, major: 0, minor: 0 };
      for (const f of (JSON.parse(report) as { findings: Array<{ severity: Severity }> }).findings) findings[f.severity] += 1;
      return { assistantId, state, findings };
    });
    return {
      taskId, state: (stateOf.get(taskId) as { state: string }).state, reviews,
      movedUp: [
        ...(runs.some((run) => run.taskId === taskId && failedChecks(run.evaluation).length > 0) ? ["checks-failed" as const] : []),
        ...(reviews.some((review) => (review.findings?.blocking ?? 0) > 0) ? ["review-blocking" as const] : []),
      ],
    };
  });
  return { missions, stopped: missions.slice(0, TRIAL_MISSIONS).filter((m) => m.movedUp.length > 0).length > MAX_MOVED_UP };
}

/** Whether Codex reviewed each mission, and what it found. */
export function codexReviews(mission: TrialMission, registry: Pick<Registry, "list">): TrialReview[] {
  const codex = new Set(registry.list().filter((a) => harnessIdOf(a.provider, a.manifestParsed) === "codex").map((a) => String(a.id)));
  return mission.reviews.filter((review) => codex.has(review.assistantId));
}

export interface ClearTaskStatus {
  on: boolean;
  version: string;
  /** It stays stopped for this rule version, whatever the setting says. */
  stopped: boolean;
  first: { of: number; missions: number; movedUp: number; maxMovedUp: number; withCodexReview: number };
  later: { missions: number; movedUp: number };
}

/** The numbers without the missions, for the status view. */
export function clearTaskStatus(db: Db, config: ResolvedConfig, registry: Pick<Registry, "list">): ClearTaskStatus {
  const { missions, stopped } = clearTrial(db);
  const first = missions.slice(0, TRIAL_MISSIONS); const later = missions.slice(TRIAL_MISSIONS);
  const movedUp = (of: TrialMission[]) => of.filter((m) => m.movedUp.length > 0).length;
  return {
    on: config.models.clearTaskRule === true, version: TASK_CLEAR_VERSION, stopped,
    first: { of: TRIAL_MISSIONS, missions: first.length, movedUp: movedUp(first), maxMovedUp: MAX_MOVED_UP,
      withCodexReview: first.filter((m) => codexReviews(m, registry).some((r) => r.state === "completed")).length },
    later: { missions: later.length, movedUp: movedUp(later) },
  };
}
