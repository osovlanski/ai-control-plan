import type { HistoricalRun } from "@agent-plane/core";
import { TaskAccounting, type TaskAccountingDeps } from "./composer/accounting.js";
import { taskKindOf } from "./telemetry.js";

/** Ended runs, newest first, with settled usage and answered approval waits. */
export function runHistory(deps: TaskAccountingDeps, limit = 500, runIds?: readonly string[]): HistoricalRun[] {
  if (runIds && runIds.length === 0) return [];
  const only = runIds ? `AND r.id IN (${runIds.map(() => "?").join(",")})` : "";
  const rows = deps.db.prepare(
    `SELECT r.id, r.task_id, r.assistant_id, r.state, r.started_at, r.ended_at, r.model_requested, r.model_resolved,
            t.goal, t.task_kind, t.classifier_version, a.provider
       FROM runs r JOIN tasks t ON t.id = r.task_id LEFT JOIN assistants a ON a.id = r.assistant_id
      WHERE r.ended_at IS NOT NULL ${only} ORDER BY r.ended_at DESC, r.rowid DESC LIMIT ?`,
  ).all(...(runIds ?? []), limit) as Array<{
    id: string; task_id: string; assistant_id: string; state: string; started_at: string; ended_at: string;
    model_requested: string | null; model_resolved: string | null; goal: string; task_kind: string | null; classifier_version: number | null; provider: string | null;
  }>;
  const settled = new Map(new TaskAccounting(deps)
    .settleRunIds(rows.map((r) => r.id)).map((s) => [s.runId, s]));
  const approvals = deps.db.prepare("SELECT created_at, answered_at FROM approvals WHERE session_id = ? AND answered_at IS NOT NULL");
  return rows.map((r) => {
    const s = settled.get(r.id);
    const hasUsage = s !== undefined && (s.tokens > 0 || s.recordCount > 0);
    const waits = (approvals.all(r.id) as Array<{ created_at: string; answered_at: string }>)
      .map((a) => Date.parse(a.answered_at) - Date.parse(a.created_at)).filter((ms) => Number.isFinite(ms) && ms >= 0);
    return {
      runId: r.id, taskId: r.task_id, assistantId: r.assistant_id, provider: r.provider,
      model: r.model_resolved ?? r.model_requested, modelRequested: r.model_requested,
      taskKind: taskKindOf({ goal: r.goal, task_kind: r.task_kind, classifier_version: r.classifier_version }),
      startedAt: r.started_at, endedAt: r.ended_at, state: r.state,
      tokens: hasUsage ? s!.split : null,
      costUsd: s?.cost.usd ?? null, costMethod: s?.cost.method ?? "unknown",
      approvalWaitsMs: waits,
    };
  });
}
