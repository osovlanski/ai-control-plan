/**
 * `cd apps/api && node --import tsx src/bin/model-results-report.ts [--db <path>]`
 *
 * How missions went, per assistant, model, effort, size and clear or not. Read-only and unmigrated, no
 * network, no goal text in the output. It has no `pnpm` name because a changed `package.json` stops the
 * server from installing the update by itself.
 *
 * A mission counts once, under what its FIRST run used, and everything it took after that counts against that
 * row: later runs add their tokens, time and cost. Left out: reviews, fix rounds of a review, comparisons, the
 * agent user's work, and missions that never ran or still run.
 *
 * `model` is what the provider said it served, and `modelRequested` what the plane asked for: a request alone is
 * no proof. A cost is `measured` by the provider or `estimated` at list price. The report reads no
 * price table, so an estimate is the one the provider's own usage record carries, and it counts only with tokens
 * and a confirmed model.
 *
 * `clearTrial` is about the rule that runs clear tasks on the lighter model first: how many of its first ten missions
 * needed the stronger one, and for each of them whether Codex reviewed it and what it found. A mission without such a
 * review says so: the checks alone can miss a mistake. These missions count while they still run.
 *
 * What the database does not hold is `unknown`, never zero. `clear` is unknown for a mission routed before the
 * label existed. A saving is shown only when every mission on both sides has a known
 * cost of the same kind and a confirmed model, each run of it included.
 */
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { CLEAR_TASK_ROWS, type RoutingExplanation, type SessionSettlement } from "@agent-plane/core";
import { loadConfig, type ResolvedConfig } from "../config.js";
import type { Db } from "../db/index.js";
import { clearTaskStatus, clearTrial, codexReviews, TRIAL_MISSIONS } from "../modules/clear-trial.js";
import { TaskAccounting } from "../modules/composer/accounting.js";
import { Registry } from "../modules/registry.js";
import { harnessIdOf } from "../modules/router.js";

const UNKNOWN = "unknown";
/** Fewer missions than this on either side say nothing about cost. */
const MIN_MISSIONS_FOR_SAVING = 5;
type FirstCheck = "passed" | "failed" | "couldNotRun" | "noProjectCheck" | "unknown";
type CostMethod = "measured" | "estimated" | "mixed" | "unknown";
type Severity = "blocking" | "major" | "minor";

interface RunRow {
  id: string; task_id: string; assistant_id: string; ended_at: string | null; started_at: string;
  source: string | null; model: string | null; requested: string | null; effort: string | null; explanation: string | null; evaluation: string | null; verified: number;
}
interface Mission {
  assistant: string; model: string; modelRequested: string; effort: string; size: string; clear: string; clearVersion: string;
  firstCheck: FirstCheck; movedUp: string[]; reviews: number; findings: Record<Severity, number>;
  tokens: number | null; durationMs: number | null; costUsd: number | null; costMethod: CostMethod;
  /** The provider confirmed the model of every run, and not only of the first. */
  modelsConfirmed: boolean;
}

const median = (values: number[]): number | null => {
  const s = [...values].sort((a, b) => a - b);
  return s.length === 0 ? null : s.length % 2 ? s[(s.length - 1) / 2]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2;
};
/** The sum, or null when one part is missing. */
const wholeSum = (values: Array<number | null>): number | null => values.reduce<number | null>((sum, v) => (sum === null || v === null ? null : sum + v), 0);
const tally = (keys: string[]): Record<string, number> => keys.reduce<Record<string, number>>((to, k) => ({ ...to, [k]: (to[k] ?? 0) + 1 }), {});

function firstCheckOf(run: RunRow): FirstCheck {
  if (!run.evaluation) return run.verified ? "unknown" : "noProjectCheck";
  const { passed, checks } = JSON.parse(run.evaluation) as { passed?: boolean; checks?: Array<{ status?: string; passed?: boolean; required?: boolean }> };
  if (!Array.isArray(checks)) return UNKNOWN;
  const required = checks.filter((c) => c.required !== false);
  if (required.length === 0) return "noProjectCheck";
  // A check from before statuses existed has only `passed`. One with neither proves nothing.
  const statuses = required.map((c) => c.status ?? (c.passed === true ? "passed" : c.passed === false ? "failed" : UNKNOWN));
  if (statuses.includes("failed")) return "failed";
  if (statuses.some((s) => !["passed", "blocked", "skipped"].includes(s))) return "unknown";
  return statuses.every((s) => s === "passed") && passed ? "passed" : statuses.every((s) => s === "passed") ? "unknown" : "couldNotRun";
}

/**
 * A run's cost, or null when it is not known. Settlement prices a run without usage at an estimated 0, and one
 * without a confirmed model at the model it was asked for. Neither is a cost that happened.
 */
export function knownCost(s: Pick<SessionSettlement, "tokens" | "cost"> | undefined, confirmedModel: string | null): { usd: number; method: "measured" | "estimated" } | null {
  if (s?.cost.usd === undefined || s.cost.method === "unknown") return null;
  if (s.cost.method === "estimated" && (s.tokens === 0 || s.cost.usd === 0 || confirmedModel === null)) return null;
  return { usd: s.cost.usd, method: s.cost.method };
}

export function readMissions(db: Db, config: ResolvedConfig): { missions: Mission[]; stillRunning: number } {
  // The decision a run was launched on, joined as the task page joins it.
  const runs = db.prepare(
    `SELECT r.id, r.task_id, r.assistant_id, r.started_at, r.ended_at, r.model_resolved AS model, r.model_requested AS requested, r.model_requested_source AS source,
            r.effort_reported AS effort, rd.explanation,
            (SELECT v.evaluation FROM verification_runs v WHERE v.session_id = r.id AND v.state = 'completed' ORDER BY v.rowid DESC LIMIT 1) AS evaluation,
            EXISTS (SELECT 1 FROM verification_runs v WHERE v.session_id = r.id) AS verified
       FROM runs r JOIN tasks t ON t.id = r.task_id
       LEFT JOIN execution_requests req ON req.id = r.execution_request_id
       LEFT JOIN execution_attempts ea ON ea.session_id = r.id
       LEFT JOIN dispatches d ON d.dispatch_id = r.dispatch_id
       LEFT JOIN routing_decisions rd ON rd.id = COALESCE(NULLIF(CAST(req.routing_decision_ref AS INTEGER), 0), ea.routing_decision_id, d.routing_decision_id)
         AND rd.task_id = r.task_id AND rd.chosen_assistant_id = r.assistant_id
      WHERE t.mode = 'single' AND t.run_as IS NULL
        AND NOT EXISTS (SELECT 1 FROM task_reviews x WHERE x.review_task_id = t.id)
        AND NOT EXISTS (SELECT 1 FROM task_review_fixes f WHERE f.fix_task_id = t.id)
      ORDER BY r.started_at, r.rowid`,
  ).all() as RunRow[];
  const settled = new Map(new TaskAccounting({ db, config, registry: new Registry(db, config) })
    .settleRunIds(runs.map((r) => r.id)).map((s) => [s.runId, s]));
  const reviewed = db.prepare("SELECT report_json AS report FROM task_reviews WHERE target_task_id = ? AND state = 'completed'");
  const fixed = db.prepare("SELECT 1 FROM task_review_fixes f JOIN task_reviews r ON r.id = f.review_id WHERE r.target_task_id = ? LIMIT 1");

  const byTask = new Map<string, RunRow[]>();
  for (const run of runs) byTask.set(run.task_id, [...(byTask.get(run.task_id) ?? []), run]);
  const missions: Mission[] = [];
  let stillRunning = 0;
  for (const [taskId, all] of byTask) {
    if (all.some((r) => r.ended_at === null)) { stillRunning += 1; continue; }
    const first = all[0]!;
    const explained = all.map((r) => (r.explanation ? JSON.parse(r.explanation) as Partial<RoutingExplanation> : undefined));
    const { taskSize, taskClear } = explained[0] ?? {};
    const findings: Record<Severity, number> = { blocking: 0, major: 0, minor: 0 };
    const reports = reviewed.all(taskId) as Array<{ report: string }>;
    for (const { report } of reports) {
      for (const f of (JSON.parse(report) as { findings: Array<{ severity: Severity }> }).findings) findings[f.severity] += 1;
    }
    const spent = all.map((r) => settled.get(r.id));
    const costs = all.map((r, i) => knownCost(spent[i], r.model));
    const methods = new Set(costs.map((c) => c?.method ?? UNKNOWN));
    missions.push({
      assistant: first.assistant_id, model: first.model ?? UNKNOWN, modelRequested: first.requested ?? UNKNOWN, effort: first.effort ?? UNKNOWN,
      size: taskSize?.size ?? UNKNOWN, clear: taskClear ? (taskClear.clear ? "clear" : "not-clear") : UNKNOWN, clearVersion: taskClear?.version ?? UNKNOWN,
      firstCheck: firstCheckOf(first),
      // A fix round is a task of its own, so it shows here and not among this mission's runs.
      movedUp: [...new Set(explained.slice(1).flatMap((e, i) =>
        all[i + 1]?.source === "task-clear" && e?.taskClear?.choice?.step === "after-failed-checks" ? ["clear-verification-failed"] :
        (e?.taskSize?.rule === "checks-failed" || e?.taskSize?.rule === "context-full" ? [e.taskSize.rule as string] : []))),
        ...(fixed.get(taskId) ? ["review-asked"] : [])],
      reviews: reports.length, findings,
      tokens: wholeSum(spent.map((s) => (s && (s.tokens > 0 || s.recordCount > 0) ? s.tokens : null))),
      durationMs: wholeSum(all.map((r) => { const ms = Date.parse(r.ended_at!) - Date.parse(r.started_at); return Number.isFinite(ms) && ms >= 0 ? ms : null; })),
      costUsd: wholeSum(costs.map((c) => c?.usd ?? null)),
      costMethod: methods.has(UNKNOWN) ? UNKNOWN : methods.size > 1 ? "mixed" : [...methods][0]!,
      modelsConfirmed: all.every((r) => r.model !== null),
    });
  }
  return { missions, stillRunning };
}

function measured(values: Array<number | null>) {
  const known = values.filter((v): v is number => v !== null);
  return { median: median(known) ?? UNKNOWN, missionsUnknown: values.length - known.length };
}

/**
 * Separate from the plane-only task cohorts. Walk ownership, never the conversation
 * (a follow-up may be unrelated). A root state alone cannot prove acceptance.
 */
export function rootUsage(db: Db, config: ResolvedConfig) {
  const rows = db.prepare(`WITH RECURSIVE
    edges(child, parent, kind) AS (
      SELECT review_task_id, target_task_id, 'review' FROM task_reviews
      UNION ALL SELECT f.fix_task_id, r.target_task_id, 'review-fix' FROM task_review_fixes f JOIN task_reviews r ON r.id = f.review_id
      UNION ALL SELECT fix_task_id, task_id, 'ci-fix' FROM mission_follow_fixes
    ),
    family(root, id, kind) AS (
      SELECT id, id, 'work' FROM tasks WHERE id NOT IN (SELECT child FROM edges WHERE child IS NOT NULL)
      UNION SELECT family.root, edges.child, edges.kind FROM family JOIN edges ON edges.parent = family.id
    )
    SELECT f.root, f.kind, r.id, r.model_resolved AS model, r.model_requested_source AS source,
      json_extract(rd.explanation, '$.taskClear.choice.step') AS step, r.started_at, r.ended_at,
      root.state, mf.state AS followState, t.run_as AS lane
    FROM family f JOIN runs r ON r.task_id = f.id JOIN tasks t ON t.id = f.id JOIN tasks root ON root.id = f.root
    LEFT JOIN mission_follows mf ON mf.task_id = f.root
    LEFT JOIN execution_requests req ON req.id = r.execution_request_id
    LEFT JOIN execution_attempts ea ON ea.session_id = r.id
    LEFT JOIN dispatches d ON d.dispatch_id = r.dispatch_id
    LEFT JOIN routing_decisions rd ON rd.id = COALESCE(NULLIF(CAST(req.routing_decision_ref AS INTEGER), 0), ea.routing_decision_id, d.routing_decision_id)
      AND rd.task_id = r.task_id AND rd.chosen_assistant_id = r.assistant_id
    ORDER BY r.started_at, r.rowid`).all() as Array<Pick<RunRow, "id" | "model" | "source" | "started_at" | "ended_at"> &
      { root: string; kind: string; state: string; followState: string | null; lane: string | null; step: string | null }>;
  const spent = new Map(new TaskAccounting({ db, config, registry: new Registry(db, config) })
    .settleRunIds(rows.map(r => r.id)).map(s => [s.runId, s]));
  const groups = new Map<string, typeof rows>();
  for (const run of rows) {
    const group = groups.get(run.root) ?? [];
    group.push(run);
    groups.set(run.root, group);
  }
  return [...groups].map(([root, runs]) => {
    const first = runs[0]!;
    const complete = runs.every(r => r.ended_at !== null);
    const costs = runs.map(r => knownCost(spent.get(r.id), r.model));
    const tokens = (side: "input" | "output") => complete ? wholeSum(runs.map(r => {
      const s = spent.get(r.id);
      return s && (s.tokens > 0 || s.recordCount > 0) ? s.split[side] : null;
    })) : null;
    const elapsed = Math.max(...runs.map(r => Date.parse(r.ended_at ?? ""))) - Date.parse(first.started_at);
    return {
      root, state: first.state, followState: first.followState, runs: runs.length, byRole: tally(runs.map(r => r.kind)),
      agentRuns: runs.filter(r => r.lane === "agent").length,
      clearMoves: runs.filter(r => r.source === "task-clear" && r.step === "after-failed-checks").length,
      inputTokens: tokens("input"), outputTokens: tokens("output"), costUsd: complete ? wholeSum(costs.map(c => c?.usd ?? null)) : null,
      costMethods: tally(costs.map(c => c?.method ?? UNKNOWN)), elapsedRunSpanMs: Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : null,
    };
  });
}

export function buildModelResultsReport(db: Db, config: ResolvedConfig) {
  const { missions, stillRunning } = readMissions(db, config);
  const groups = new Map<string, Mission[]>();
  for (const m of missions) {
    const key = JSON.stringify([m.assistant, m.model, m.modelRequested, m.effort, m.size, m.clear]);
    groups.set(key, [...(groups.get(key) ?? []), m]);
  }
  const rows = [...groups.values()].map((of) => {
    const { assistant, model, modelRequested, effort, size, clear } = of[0]!;
    const checks: Record<FirstCheck, number> = { passed: 0, failed: 0, couldNotRun: 0, noProjectCheck: 0, unknown: 0 };
    for (const m of of) checks[m.firstCheck] += 1;
    const withReview = of.filter((m) => m.reviews > 0);
    const sum = (s: Severity) => withReview.reduce((n, m) => n + m.findings[s], 0);
    return {
      assistant, model, modelRequested, effort, size, clear, missions: of.length,
      checksFirstTime: checks,
      movedUp: { missions: of.filter((m) => m.movedUp.length > 0).length, why: tally(of.flatMap((m) => m.movedUp)) },
      reviews: withReview.length === 0 ? { missionsReviewed: 0, findings: UNKNOWN } : { missionsReviewed: withReview.length, findings: { blocking: sum("blocking"), major: sum("major"), minor: sum("minor") } },
      tokens: measured(of.map((m) => m.tokens)), durationMs: measured(of.map((m) => m.durationMs)), costUsd: { ...measured(of.map((m) => m.costUsd)), methods: tally(of.map((m) => m.costMethod)) },
    };
  }).sort((a, b) => a.assistant.localeCompare(b.assistant) || b.missions - a.missions || a.model.localeCompare(b.model));
  return {
    scope: "Single plane tasks excluding reviews and review fixes. CI fixes count separately.",
    rootScope: "Recorded runs on both lanes, grouped with reviews and repairs. Null totals are incomplete. Acceptance is not inferred.",
    roots: rootUsage(db, config),
    missions: missions.length, stillRunning, clearVersions: tally(missions.map((m) => m.clearVersion)), rows,
    savingOnClearMissions: savings(db, config, missions),
    clearTrial: trial(db, config),
  };
}

function trial(db: Db, config: ResolvedConfig) {
  const registry = new Registry(db, config);
  const status = clearTaskStatus(db, config, registry);
  const firstOf = (basis?: "project-checks") => clearTrial(db, basis).missions.slice(0, TRIAL_MISSIONS).map((m) => {
    const reviews = codexReviews(m, registry);
    return { taskId: m.taskId, state: m.state, movedUp: m.movedUp, codexReview: reviews.length === 0 ? "none" : reviews.map(({ state, findings }) => ({ state, findings: findings ?? UNKNOWN })) };
  });
  return {
    ...status,
    firstMissions: firstOf(),
    ...(status.withChecks ? { withChecks: { ...status.withChecks, firstMissions: firstOf("project-checks") } } : {}),
  };
}

interface Saving { usdPerMission: number | typeof UNKNOWN; why?: string; costMethod?: CostMethod; missions: Record<string, number> }

/** Clear missions that started on the clear row's model against those that started on another one, whole missions with their retries. */
function savings(db: Db, config: ResolvedConfig, missions: Mission[]): Record<string, Saving> {
  return Object.fromEntries(new Registry(db, config).list().flatMap((a): Array<[string, Saving]> => {
    const harness = harnessIdOf(a.provider, a.manifestParsed);
    const model = harness !== undefined && Object.hasOwn(CLEAR_TASK_ROWS, harness) ? CLEAR_TASK_ROWS[harness]!.first.model : undefined;
    if (!model) return [];
    const clear = missions.filter((m) => m.assistant === a.id && m.clear === "clear");
    // The provider reports an exact id (`claude-sonnet-5-6`), the row names the alias.
    const light = clear.filter((m) => m.model === model || m.model.split(/[-.:/[]/).includes(model));
    const other = clear.filter((m) => m.model !== UNKNOWN && !light.includes(m));
    const why = clear.some((m) => !m.modelsConfirmed) ? "a clear mission has no confirmed model"
      : Math.min(light.length, other.length) < MIN_MISSIONS_FOR_SAVING ? `fewer than ${MIN_MISSIONS_FOR_SAVING} clear missions on ${model} or on another model`
      : clear.some((m) => m.costUsd === null) ? "a clear mission has no known cost"
      : clear.some((m) => m.costMethod !== clear[0]!.costMethod || m.costMethod === "mixed") ? "the costs are not all of one kind (measured or estimated)" : undefined;
    if (why) return [[a.id, { usdPerMission: UNKNOWN, why, missions: { [model]: light.length, other: other.length } }]];
    const mean = (of: Mission[]) => of.reduce((n, m) => n + m.costUsd!, 0) / of.length;
    return [[a.id, { usdPerMission: mean(other) - mean(light), costMethod: clear[0]!.costMethod, missions: { [model]: light.length, other: other.length } }]];
  }));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const i = process.argv.indexOf("--db");
  const config = loadConfig(process.env);
  const db: Db = new Database(i > 0 ? resolve(process.argv[i + 1]!) : config.dbPath, { readonly: true, fileMustExist: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'task_review_fixes'").get()) throw new Error("the database lacks 074_review_fixes.sql; start the plane once on this checkout");
    console.log(JSON.stringify(buildModelResultsReport(db, config), null, 2));
  } catch (err) {
    console.error((err as Error).message); process.exitCode = 1;
  } finally { db.close(); }
}
