/**
 * ver-02 (API 2.23): which acceptance criteria are verified, failed or unverified for a SHA.
 *
 * Read-only and derived at read time from `acceptance_runs` (P0-4), which already keeps one row per
 * run, never reset, with every command's result in `commands_json`. From ver-02 a backlog command
 * may carry `criterion` text, copied into that JSON with the command, so each run keeps the exact
 * criterion it checked. Nothing here writes, and no SHA is ever matched by the worktree.
 *
 * Status of one criterion at one SHA, from the latest run of the item at that SHA:
 * - `verified`: its command passed, and the run reached a verdict that stands for that command
 *   (the run passed, or it failed on a later command).
 * - `failed`: its command failed or timed out.
 * - `unverified`: anything else: never reached (an earlier command failed, a stop, a cut, a crash),
 *   still running, or passed in a run whose own verdict does not stand (for example the tree hash
 *   changed). Missing evidence is never a pass.
 */
import type { FastifyInstance } from "fastify";
import type { Db } from "../db/index.js";

export const ACCEPTANCE_CRITERIA_ROUTE = "/api/autopilot/criteria";

export type CriterionStatus = "verified" | "failed" | "unverified";

export interface CriterionAtSha {
  /** 1-based position of the command in the run's list. */
  index: number;
  /** The criterion text as the run recorded it; null for a command written without one. */
  criterion: string | null;
  command: string;
  status: CriterionStatus;
  /** The command's own status in the run (`passed`, `failed`, `pending`, ...). */
  commandStatus: string;
  exitCode: number | null;
  /** Why an unverified criterion is unverified; absent otherwise. */
  reason?: string;
}

export interface RunRef { acceptanceRunId: string; attemptId: string; attemptNo: number; runNo: number; state: string; reason: string | null; startedAt: string; endedAt: string | null }

export interface CriteriaAtSha {
  itemId: string;
  sha: string;
  /** The run the statuses come from: the latest run of the item at this SHA. */
  run: RunRef;
  criteria: CriterionAtSha[];
  counts: Record<CriterionStatus, number>;
  /** Every run of the item at this SHA, oldest first: nothing is overwritten. */
  history: RunRef[];
}

export interface ShaSummary { sha: string; run: RunRef; counts: Record<CriterionStatus, number> }

interface Row {
  id: string; attempt_id: string; attempt_no: number; run_no: number; sha: string; state: string; reason: string | null;
  commands_json: string; started_at: string; ended_at: string | null;
}
type StoredCommand = { run?: unknown; criterion?: unknown; status?: unknown; exitCode?: unknown };

const ref = (r: Row): RunRef => ({
  acceptanceRunId: r.id, attemptId: r.attempt_id, attemptNo: r.attempt_no, runNo: r.run_no, state: r.state,
  reason: r.reason, startedAt: r.started_at, endedAt: r.ended_at,
});

function rowsForItem(db: Db, itemId: string): Row[] {
  return db.prepare(
    `SELECT ar.id, ar.attempt_id, a.attempt_no, ar.run_no, ar.sha, ar.state, ar.reason, ar.commands_json, ar.started_at, ar.ended_at
       FROM acceptance_runs ar JOIN autopilot_attempts a ON a.id = ar.attempt_id
      WHERE a.item_id = ? AND ar.sha IS NOT NULL
      ORDER BY a.attempt_no, ar.run_no`,
  ).all(itemId) as Row[];
}

function commandsOf(r: Row): StoredCommand[] {
  try {
    const v = JSON.parse(r.commands_json) as unknown;
    return Array.isArray(v) ? (v as StoredCommand[]) : [];
  } catch {
    return [];
  }
}

/** The statuses of one run's criteria. Pure over the stored row. */
export function criteriaOfRun(r: Row): CriterionAtSha[] {
  const commands = commandsOf(r);
  const someFailed = commands.some((c) => c.status === "failed" || c.status === "timed_out");
  // A passed command counts only when the run's verdict stands for it.
  const verdictStands = r.state === "passed" || (r.state === "failed" && someFailed);
  return commands.map((c, i) => {
    const commandStatus = typeof c.status === "string" ? c.status : "unknown";
    const base = {
      index: i + 1,
      criterion: typeof c.criterion === "string" ? c.criterion : null,
      command: typeof c.run === "string" ? c.run : "",
      commandStatus,
      exitCode: typeof c.exitCode === "number" ? c.exitCode : null,
    };
    if (commandStatus === "failed" || commandStatus === "timed_out") return { ...base, status: "failed" as const };
    if (commandStatus === "passed" && verdictStands) return { ...base, status: "verified" as const };
    const reason = commandStatus === "passed"
      ? `the run ended ${r.state}${r.reason ? `: ${r.reason}` : ""}`
      : commandStatus === "pending" ? "not reached in this run" : `command ${commandStatus} in a run that ended ${r.state}`;
    return { ...base, status: "unverified" as const, reason };
  });
}

function count(criteria: CriterionAtSha[]): Record<CriterionStatus, number> {
  const c = { verified: 0, failed: 0, unverified: 0 };
  for (const x of criteria) c[x.status] += 1;
  return c;
}

/** Every SHA the item's acceptance ran on, newest run first, with the latest run's counts. */
export function criteriaShas(db: Db, itemId: string): ShaSummary[] {
  const latest = new Map<string, Row>();
  for (const r of rowsForItem(db, itemId)) latest.set(r.sha, r);
  return [...latest.values()].reverse().map((r) => ({ sha: r.sha, run: ref(r), counts: count(criteriaOfRun(r)) }));
}

/**
 * The item's criteria at one SHA. `sha` may be a prefix of at least 7 hex characters; one that
 * matches two SHAs is `ambiguous`. No run at the SHA is `none` (no criterion is claimed for it).
 */
export function criteriaAtSha(db: Db, itemId: string, sha: string):
  { kind: "ok"; value: CriteriaAtSha } | { kind: "none" } | { kind: "ambiguous"; shas: string[] } {
  const rows = rowsForItem(db, itemId).filter((r) => r.sha.startsWith(sha));
  const shas = [...new Set(rows.map((r) => r.sha))];
  if (shas.length === 0) return { kind: "none" };
  if (shas.length > 1) return { kind: "ambiguous", shas };
  const last = rows.at(-1)!;
  const criteria = criteriaOfRun(last);
  return { kind: "ok", value: { itemId, sha: last.sha, run: ref(last), criteria, counts: count(criteria), history: rows.map(ref) } };
}

const ITEM_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const SHA_RE = /^[0-9a-f]{7,64}$/;

/** Registers `GET /api/autopilot/criteria?item=<id>[&sha=<sha>]` under `guard` (`tasks.read`). */
export function registerAcceptanceCriteriaRoute(app: FastifyInstance, guard: { config: { auth: { require: string } } }, db: Db): void {
  app.get<{ Querystring: { item?: string; sha?: string } }>(ACCEPTANCE_CRITERIA_ROUTE, guard, (req, reply) => {
    const { item, sha } = req.query;
    if (typeof item !== "string" || item.length > 60 || !ITEM_RE.test(item)) return reply.status(400).send({ error: "invalid_input", detail: "item must be a backlog item id" });
    if (sha === undefined) return { itemId: item, shas: criteriaShas(db, item) };
    if (typeof sha !== "string" || !SHA_RE.test(sha)) return reply.status(400).send({ error: "invalid_input", detail: "sha must be 7 to 64 lowercase hex characters" });
    const found = criteriaAtSha(db, item, sha);
    if (found.kind === "ambiguous") return reply.status(409).send({ error: "ambiguous_sha", shas: found.shas });
    if (found.kind === "none") return reply.status(404).send({ error: "not_found", detail: `no acceptance run of ${item} at ${sha}` });
    return found.value;
  });
}
