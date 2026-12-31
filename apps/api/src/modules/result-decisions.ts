/**
 * API 2.81: what the owner decides about a finished result whose checks did not pass. The run ended and the plane's
 * own checks refused it, so the task waits (`verification_failed`). Two answers move it on: the owner takes the result
 * as it is, or sends it back with what to fix, and the work continues in the same worktree. No other pause has a
 * result to take, and neither answer changes what the checks said.
 */
import { MAX_SESSION_INPUT_TEXT_BYTES, redactText, type ResultDecision } from "@agent-plane/core";
import type { Db } from "../db/index.js";
import type { TaskStore } from "./tasks.js";

export class ResultDecisionError extends Error {
  constructor(readonly status: number, readonly reason: string, message: string) { super(message); }
}

interface Check { name?: string; status?: string; passed?: boolean; required?: boolean; summary?: string }
export interface WaitingResult { runId: string; assistantId: string; checks: ResultDecision["checks"]; unmet: Check[] }

const latestRun = (db: Db, taskId: string) => db.prepare("SELECT id, assistant_id AS assistantId, ended_at AS endedAt FROM runs WHERE task_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1")
  .get(taskId) as { id: string; assistantId: string; endedAt: string | null } | undefined;

/** The required checks of a run that did not pass. */
function unmetChecks(db: Db, runId: string): Check[] {
  const row = db.prepare("SELECT evaluation FROM verification_runs WHERE session_id = ? AND state = 'completed' ORDER BY rowid DESC LIMIT 1").get(runId) as { evaluation: string | null } | undefined;
  const { checks } = JSON.parse(row?.evaluation ?? "{}") as { checks?: Check[] };
  return (checks ?? []).filter((c) => c.required !== false && c.status !== "passed" && !(c.status === undefined && c.passed));
}

export class ResultDecisions {
  constructor(private d: { db: Db; tasks: TaskStore; now: () => Date }) {}

  /** The result that waits for the owner. `runId` is the one they looked at: another run since then is another result. */
  waiting(taskId: string, runId?: string): WaitingResult {
    const row = this.d.tasks.get(taskId);
    if (!row) throw new ResultDecisionError(404, "not_found", "not found");
    const run = latestRun(this.d.db, taskId);
    if (row.state !== "WAITING_INPUT" || row.pause_kind !== "verification_failed" || !run?.endedAt) {
      throw new ResultDecisionError(409, "no_result_waits", `Task ${taskId} is ${row.state}${row.pause_kind ? ` (${row.pause_kind})` : ""}; no result waits for a decision`);
    }
    if (runId !== undefined && runId !== run.id) throw new ResultDecisionError(409, "result_changed", "there is a newer result than the one you looked at");
    const unmet = unmetChecks(this.d.db, run.id);
    return { runId: run.id, assistantId: run.assistantId, unmet, checks: unmet.length > 0 && unmet.every((c) => c.status === "blocked") ? "blocked" : "failed" };
  }

  /** Inside the transaction that moves the task on, so a decision and what it did are one commit. */
  record(taskId: string, result: WaitingResult, kind: ResultDecision["kind"], note: string | null): void {
    this.d.db.prepare("INSERT INTO result_decisions (task_id, run_id, kind, note, checks, decided_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(taskId, result.runId, kind, note === null ? null : redactText(note), result.checks, this.d.now().toISOString());
  }

  list(taskId: string): ResultDecision[] {
    return (this.d.db.prepare("SELECT run_id AS runId, kind, note, checks, decided_at AS at FROM result_decisions WHERE task_id = ? ORDER BY id").all(taskId) as Array<ResultDecision & { note: string | null }>)
      .map(({ note, ...d }) => ({ ...d, ...(note === null ? {} : { note }) }));
  }
}

/** What to fix, as the owner wrote it, or a refusal. */
export function fixNote(value: unknown): string {
  const note = typeof value === "string" ? value.trim() : "";
  if (!note) throw new ResultDecisionError(400, "invalid_input", "note says what to fix");
  if (Buffer.byteLength(note, "utf8") > MAX_SESSION_INPUT_TEXT_BYTES) throw new ResultDecisionError(413, "note_too_long", `note holds up to ${MAX_SESSION_INPUT_TEXT_BYTES} bytes`);
  return note;
}

/** The fix that the owner asked for and no run has started on yet: who made the result, and what the next run is told. */
export function openFix(db: Db, taskId: string): { assistantId: string; reason: string } | undefined {
  const run = latestRun(db, taskId);
  const row = run && db.prepare("SELECT kind, note FROM result_decisions WHERE task_id = ? AND run_id = ? ORDER BY id DESC LIMIT 1").get(taskId, run.id) as { kind: string; note: string } | undefined;
  if (row?.kind !== "fix") return undefined;
  const unmet = unmetChecks(db, run!.id);
  return { assistantId: run!.assistantId, reason: [
    "The work was finished, and the person who asked for it read the result and wants this fixed:", row.note,
    ...(unmet.length ? ["", "The project's checks did not pass on it:", ...unmet.map((c) => `- ${c.name ?? "check"}: ${(c.summary ?? "").trim().slice(0, 1_000)}`)] : []),
    "", "The changes are in this worktree. Do not start over: do what the person asks, and leave the rest of the work as it is.",
  ].join("\n") };
}
