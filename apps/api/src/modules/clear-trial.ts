/**
 * How `models.clearTaskRule` is doing, read from the stored runs: which clear missions it started on the lighter
 * model, and which of them needed the stronger one. Nothing is kept beside those records, so a restart, or
 * turning the setting off and on, resets nothing. Only the current rule version counts.
 *
 * A mission needed the stronger model when a required check ran on its first try and failed, or when a completed
 * review of it found a blocking problem. A check that could not run says nothing about the model.
 */
import { TASK_CLEAR_VERSION, type ClearChoice, type ClearHold, type RoutingExplanation, type TaskIntent } from "@agent-plane/core";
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

/**
 * A run that reached its provider, with the routing decision it was launched on, joined as the task page joins it.
 * Reached: the provider answered, or its start is still open. A session cancelled or refused before that is no try,
 * and neither is a start that settled without an answer. So a run can leave this list only that way, which gives
 * its place to a later one: a stop never undoes itself.
 */
const RUNS = `SELECT r.id, r.task_id AS taskId, r.assistant_id AS assistantId, r.model_requested AS model, r.model_requested_source AS source,
    json_extract(rd.explanation, '$.taskClear.version') AS version, json_extract(rd.explanation, '$.taskClear.choice.step') AS step, json_extract(rd.explanation, '$.taskClear.choice.basis') AS basis,
    (SELECT v.evaluation FROM verification_runs v WHERE v.session_id = r.id AND v.state = 'completed' ORDER BY v.rowid DESC LIMIT 1) AS evaluation
  FROM runs r
  LEFT JOIN execution_requests req ON req.id = r.execution_request_id
  LEFT JOIN execution_attempts ea ON ea.session_id = r.id
  LEFT JOIN dispatches d ON d.dispatch_id = r.dispatch_id
  LEFT JOIN routing_decisions rd ON rd.id = COALESCE(NULLIF(CAST(req.routing_decision_ref AS INTEGER), 0), ea.routing_decision_id, d.routing_decision_id)
    AND rd.task_id = r.task_id AND rd.chosen_assistant_id = r.assistant_id
  WHERE (r.provider_start_acked = 1 OR r.provider_session_ref IS NOT NULL OR (ea.entered_at IS NOT NULL AND ea.state NOT IN ('settled', 'dropped')))`;
interface RunRow { id: string; taskId: string; assistantId: string; model: string | null; source: string | null; version: string | null; step: string | null; basis: "project-checks" | null; evaluation: string | null }

/** The required checks that ran and failed. A blocked or skipped one is not here. */
function failedChecks(evaluation: string | null): FailedCheck[] {
  const { checks } = JSON.parse(evaluation ?? "{}") as { checks?: Array<{ name?: string; status?: string; passed?: boolean; required?: boolean; summary?: string }> };
  return (checks ?? []).filter((c) => c.required !== false && (c.status ?? (c.passed === false ? "failed" : undefined)) === "failed")
    .map((c) => ({ name: c.name ?? "check", summary: c.summary ?? "" }));
}
const isFirstTry = (run: RunRow): boolean => run.source === "task-clear" && run.step === "first" && run.version === TASK_CLEAR_VERSION;

const lastRun = (db: Db, taskId: string): RunRow | undefined => (db.prepare(`${RUNS} AND r.task_id = ? ORDER BY r.rowid DESC LIMIT 1`).all(taskId) as RunRow[])[0];

/** The task's last try, when it was this rule version's first one and the checks refused its work. Any later try, however it ended, used the move up. */
export function failedFirstTry(db: Db, taskId: string): { runId: string; basis: ClearChoice["basis"]; assistantId: string; model: string; checks: FailedCheck[] } | undefined {
  const last = lastRun(db, taskId); const checks = failedChecks(last?.evaluation ?? null);
  return last && isFirstTry(last) && checks.length > 0 ? { runId: last.id, basis: last.basis ?? undefined, assistantId: last.assistantId, model: last.model ?? "the lighter model", checks } : undefined;
}

/** Why this workspace cannot run the rule as it promises: the next try starts through the scheduler, and an effort reaches the assistant only with `applyEffort`. */
export function clearSetupHold({ scheduler, models, execution }: Pick<ResolvedConfig, "scheduler" | "models" | "execution">): Extract<ClearHold, "no-automatic-next-try" | "effort-not-applied"> | undefined {
  if (scheduler?.enabled === false) return "no-automatic-next-try";
  return models.selection.applyEffort === true && execution.harnessModes.single ? undefined : "effort-not-applied";
}

/** Whether the setting covers this start now: `true` covers clear tasks only. */
const covers = (config: ResolvedConfig, basis: ClearChoice["basis"]): boolean => (basis ? config.models.clearTaskRule === "with-checks" : !!config.models.clearTaskRule);

/** The first try that the stronger model has to follow now, on the same assistant. A model that a person picked ends it. */
export function clearMoveUp(db: Db, config: ResolvedConfig, taskId: string, intent: Pick<TaskIntent, "overrides">): ReturnType<typeof failedFirstTry> {
  if (!config.models.clearTaskRule || config.models.costRouting || intent.overrides?.model || clearSetupHold(config)) return undefined;
  const failed = failedFirstTry(db, taskId);
  return failed && covers(config, failed.basis) && (intent.overrides?.assistantId ?? failed.assistantId) === failed.assistantId ? failed : undefined;
}

/** The task still stands after its first try, and no stronger model may follow it by itself now: a setting or the rule version changed since. */
export function clearMoveUpEnded(db: Db, config: ResolvedConfig, taskId: string, intent: Pick<TaskIntent, "overrides">): boolean {
  const last = lastRun(db, taskId);
  return last?.source === "task-clear" && last.step === "first" && !clearMoveUp(db, config, taskId, intent);
}

/** Whether a stored decision that no provider has seen may still start: one that this rule chose stands only while the rule would choose it now. */
export function clearChoiceStands(db: Db, config: ResolvedConfig, taskId: string, intent: Pick<TaskIntent, "overrides">, { chosen, taskClear }: Pick<RoutingExplanation, "chosen" | "taskClear">): boolean {
  if (!taskClear?.choice) return true;
  if (!covers(config, taskClear.choice.basis) || config.models.costRouting || clearSetupHold(config) || taskClear.version !== TASK_CLEAR_VERSION) return false;
  return taskClear.choice.step === "first" ? !clearTrial(db, taskClear.choice.basis).stopped : clearMoveUp(db, config, taskId, intent)?.assistantId === chosen;
}

/** The missions of one kind: clear ones, or with `project-checks` those that only the project's checks speak for. Each kind has its own ten and its own stop. */
export function clearTrial(db: Db, basis?: ClearChoice["basis"]): ClearTrial {
  const runs = (db.prepare(`${RUNS} AND r.model_requested_source = 'task-clear' ORDER BY COALESCE(ea.entered_at, r.started_at), r.rowid`).all() as RunRow[]).filter((run) => isFirstTry(run) && (run.basis ?? undefined) === basis);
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

interface TrialCounts {
  /** It stays stopped for this rule version, whatever the setting says. */
  stopped: boolean;
  first: { of: number; missions: number; movedUp: number; maxMovedUp: number; withCodexReview: number };
  later: { missions: number; movedUp: number };
}
/** The counts here are of the clear missions. */
export interface ClearTaskStatus extends TrialCounts {
  on: boolean;
  version: string;
  /** On, and still choosing nothing: a setting that it needs is off. */
  held?: ReturnType<typeof clearSetupHold>;
  /** The missions that only the project's checks speak for: while the setting covers them, or once one has run (API 2.85). */
  withChecks?: TrialCounts & { on: boolean };
}

/** The numbers without the missions, for the status view. */
export function clearTaskStatus(db: Db, config: ResolvedConfig, registry: Pick<Registry, "list">): ClearTaskStatus {
  const counts = (basis?: ClearChoice["basis"]): TrialCounts => {
    const { missions, stopped } = clearTrial(db, basis);
    const first = missions.slice(0, TRIAL_MISSIONS); const later = missions.slice(TRIAL_MISSIONS);
    const movedUp = (of: TrialMission[]) => of.filter((m) => m.movedUp.length > 0).length;
    return {
      stopped,
      first: { of: TRIAL_MISSIONS, missions: first.length, movedUp: movedUp(first), maxMovedUp: MAX_MOVED_UP,
        withCodexReview: first.filter((m) => codexReviews(m, registry).some((r) => r.state === "completed")).length },
      later: { missions: later.length, movedUp: movedUp(later) },
    };
  };
  const on = covers(config, undefined);
  const held = on ? clearSetupHold(config) : undefined;
  const checked = { on: covers(config, "project-checks"), ...counts("project-checks") };
  return {
    on, version: TASK_CLEAR_VERSION, ...(held ? { held } : {}), ...counts(),
    ...(checked.on || checked.first.missions > 0 ? { withChecks: checked } : {}),
  };
}
