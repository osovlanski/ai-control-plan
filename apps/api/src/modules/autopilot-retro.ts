/**
 * G5 (API 2.27): a retro of Autopilot attempts from plane records, every line cited.
 *
 * Read-only and derived at read time. It takes the attempts created in a window and groups their
 * non-pass outcomes by what the plane stored about them:
 * - `acceptance`: an acceptance run (P0-4) that ended `failed`, `blocked`, `cut` or `crashed`, with
 *   its own reason. A later passing run of the same attempt does not erase it.
 * - `attempt`: an attempt that ended `failed`, `blocked`, `cancelled`, `conflict` or `external`,
 *   with the attempt's reason.
 * An attempt that ended because its last acceptance run did not pass (its reason is the one the
 * acceptance runner wrote, see ACCEPTANCE_ATTEMPT_REASONS) is listed once, under that run: the
 * attempt-level row would count the same failure twice.
 * A group is (source, state, reason) exactly as stored: no text is paraphrased, merged or guessed.
 * Each outcome cites `taskId/attemptId/runNo` (`-` for a task the attempt never got or an
 * attempt-level outcome). Fewer than RETRO_MIN_ATTEMPTS attempts is `insufficient evidence`: no
 * groups and no top reason are served, so nothing reads a pattern into one or two attempts.
 */
import type { FastifyInstance } from "fastify";
import type { Db } from "../db/index.js";

export const AUTOPILOT_RETRO_ROUTE = "/api/autopilot/retro";
export const RETRO_MIN_ATTEMPTS = 3;
const ACCEPTANCE_NON_PASS = ["failed", "blocked", "cut", "crashed"] as const;
const ATTEMPT_NON_PASS = ["failed", "blocked", "cancelled", "conflict", "external"] as const;

export interface RetroCitation { taskId: string | null; attemptId: string; runNo: number | null }

export interface RetroOutcome {
  source: "acceptance" | "attempt";
  state: string;
  reason: string | null;
  itemId: string;
  attemptNo: number;
  /** When the outcome ended (the run's or the attempt's end), else when it was last updated. */
  at: string;
  cite: RetroCitation;
}

export interface RetroGroup {
  source: "acceptance" | "attempt";
  state: string;
  reason: string | null;
  count: number;
  outcomes: RetroOutcome[];
}

export interface RetroAttempt { attemptId: string; itemId: string; attemptNo: number; taskId: string | null; state: string; createdAt: string }

interface RetroBase { since: string; until: string; minimumAttempts: number; attempts: RetroAttempt[] }
export type AutopilotRetro =
  | (RetroBase & { sufficient: false })
  | (RetroBase & {
    sufficient: true; groups: RetroGroup[]; topReason: RetroGroup | null;
    /** Other groups with as many outcomes as `topReason`: when above 0, the top is first among equals, not a pattern. */
    topReasonTiedWith: number;
    passedAttempts: number;
  });

interface AttemptRow { id: string; item_id: string; attempt_no: number; task_id: string | null; state: string; reason: string | null; created_at: string; updated_at: string; final_at: string | null }
interface RunRow { attempt_id: string; run_no: number; state: string; reason: string | null; started_at: string; ended_at: string | null }

/** The attempt reasons the acceptance runner writes (acceptance-run.ts, the verdict table). */
const ACCEPTANCE_ATTEMPT_REASONS = new Set([
  "stop: acceptance stopped", "acceptance: tracked tree changed", "budget_exhausted: acceptance cut at the deadline",
  "acceptance cut during a command that is not replay-safe", "acceptance could not run",
  "acceptance stopped by the admission hold after a command that is not replay-safe",
]);
const endedByRun = (attemptReason: string | null, last: RunRow | undefined): boolean =>
  !!last && last.state !== "passed" && attemptReason !== null &&
  (attemptReason === `acceptance failed: ${last.reason}` || ACCEPTANCE_ATTEMPT_REASONS.has(attemptReason));

const tableExists = (db: Db, name: string) =>
  !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);

/** The retro of attempts created in [since, until). Pure over the rows; nothing writes. */
export function autopilotRetro(db: Db, since: string, until: string): AutopilotRetro {
  const rows = tableExists(db, "autopilot_attempts")
    ? db.prepare(
      `SELECT id, item_id, attempt_no, task_id, state, reason, created_at, updated_at, final_at
         FROM autopilot_attempts WHERE created_at >= ? AND created_at < ? ORDER BY created_at, rowid`,
    ).all(since, until) as AttemptRow[]
    : [];
  const attempts: RetroAttempt[] = rows.map((a) => ({ attemptId: a.id, itemId: a.item_id, attemptNo: a.attempt_no, taskId: a.task_id, state: a.state, createdAt: a.created_at }));
  const base = { since, until, minimumAttempts: RETRO_MIN_ATTEMPTS, attempts };
  if (rows.length < RETRO_MIN_ATTEMPTS) return { ...base, sufficient: false };

  const runsOf = tableExists(db, "acceptance_runs")
    ? db.prepare(
      `SELECT attempt_id, run_no, state, reason, started_at, ended_at FROM acceptance_runs
        WHERE attempt_id = ? ORDER BY run_no, rowid`,
    )
    : undefined;
  const outcomes: RetroOutcome[] = [];
  let passedAttempts = 0;
  for (const a of rows) {
    const runs = (runsOf?.all(a.id) ?? []) as RunRow[];
    if (runs.some((r) => r.state === "passed")) passedAttempts += 1;
    for (const r of runs) {
      if (!(ACCEPTANCE_NON_PASS as readonly string[]).includes(r.state)) continue;
      outcomes.push({
        source: "acceptance", state: r.state, reason: r.reason, itemId: a.item_id, attemptNo: a.attempt_no,
        at: r.ended_at ?? r.started_at, cite: { taskId: a.task_id, attemptId: a.id, runNo: r.run_no },
      });
    }
    if ((ATTEMPT_NON_PASS as readonly string[]).includes(a.state) && !endedByRun(a.reason, runs.at(-1))) {
      outcomes.push({
        source: "attempt", state: a.state, reason: a.reason, itemId: a.item_id, attemptNo: a.attempt_no,
        at: a.final_at ?? a.updated_at, cite: { taskId: a.task_id, attemptId: a.id, runNo: null },
      });
    }
  }

  const byKey = new Map<string, RetroGroup>();
  for (const o of outcomes) {
    const key = JSON.stringify([o.source, o.state, o.reason]);
    const g = byKey.get(key) ?? { source: o.source, state: o.state, reason: o.reason, count: 0, outcomes: [] };
    g.count += 1;
    g.outcomes.push(o);
    byKey.set(key, g);
  }
  // Most outcomes first; ties by first occurrence, so the order never depends on map internals.
  const groups = [...byKey.values()].sort((x, y) => y.count - x.count);
  const top = groups[0] ?? null;
  const topReasonTiedWith = top ? groups.filter((g) => g !== top && g.count === top.count).length : 0;
  return { ...base, sufficient: true, groups, topReason: top, topReasonTiedWith, passedAttempts };
}

const ISO_RE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z)?$/;
const MAX_WINDOW_DAYS = 366;

/** Registers `GET /api/autopilot/retro?since=<ISO>[&until=<ISO>]` under `guard` (`tasks.read`). */
export function registerAutopilotRetroRoute(app: FastifyInstance, guard: { config: { auth: { require: string } } }, db: Db, now: () => Date = () => new Date()): void {
  app.get<{ Querystring: { since?: string; until?: string } }>(AUTOPILOT_RETRO_ROUTE, guard, (req, reply) => {
    const { since, until } = req.query;
    const parse = (v: string | undefined) => (typeof v === "string" && ISO_RE.test(v) && Number.isFinite(Date.parse(v)) ? new Date(Date.parse(v)) : undefined);
    const from = parse(since);
    if (!from) return reply.status(400).send({ error: "invalid_input", detail: "since must be a UTC date (YYYY-MM-DD) or timestamp ending in Z" });
    const to = until === undefined ? now() : parse(until);
    if (!to) return reply.status(400).send({ error: "invalid_input", detail: "until must be a UTC date (YYYY-MM-DD) or timestamp ending in Z" });
    if (to <= from) return reply.status(400).send({ error: "invalid_input", detail: "until must be after since" });
    if (to.getTime() - from.getTime() > MAX_WINDOW_DAYS * 86_400_000) return reply.status(400).send({ error: "invalid_input", detail: `the window is at most ${MAX_WINDOW_DAYS} days` });
    return autopilotRetro(db, from.toISOString(), to.toISOString());
  });
}
