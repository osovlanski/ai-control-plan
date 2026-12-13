import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import {
  isOperatorTarget, isOperatorTrial, jcs, operatorEvidence, sameOperatorTarget,
  type OperatorTarget, type OperatorTrial,
} from "@agent-plane/core";
import { discoverOperatorModels } from "../modules/operator-model-discovery.js";
import { compareLab } from "./paired.js";

const suiteVersion = "codex-low-v1";
const models = ["gpt-6.2-sol", "gpt-6.3-astra"] as const;
const cases = [
  ["boundary", "Return just the missing integer in JS: [2,3,4].slice(1,2)[0] === ?", "3"],
  ["filter", "Return just the JS result as compact JSON: [2,7,4].filter(n => n%2 === 0)", "[2,4]"],
  ["nullish", "Return just the JS result as an integer: (0 ?? 9) + (null ?? 2)", "2"],
] as const;
const requests = models.length * cases.length;

// Supplied by a trusted owner-policy reader, never inferred from the inventory.
export interface PilotGrant {
  approved: boolean;
  targets: [OperatorTarget, OperatorTarget];
  suiteVersion: string;
  effort: "low";
  expiresAtMs: number;
  dailyRequests: number;
  dailyQuotaBps: number;
  maxQuotaBpsPerRequest: number;
  maxUsd: number;
  minimumPairs: number;
  minimumPassRate: number;
  maxP95Ms: number;
}

// The transport owns authentication, cancellation and hard ceilings. A provider
// without a reliable per-request bound or reported effort cannot qualify.
interface Probe {
  scope: OperatorTarget;
  cacheRevision: string;
  batch: unknown;
  quotaRemainingBps: number | null;
  enforcedQuotaBpsPerRequest: number | null;
  reportsEffort: boolean;
}
type Reply = { status: "denied" | "timeout" | "rate-limited" } |
  { status: "ok"; answer: string; resolvedModel: string; reportedEffort: string | null };
export interface PilotTransport {
  inspect(): Probe;
  run(request: { model: string; effort: "low"; prompt: string; deadlineMs: number; maxQuotaBps: number }): Promise<Reply>;
}
const positive = (value: number | null): value is number =>
  value !== null && Number.isSafeInteger(value) && value > 0;

export function pilotBlockers(g: PilotGrant, probe: Probe, now: number, remaining = requests): string[] {
  if (!g || !Array.isArray(g.targets) || g.targets.length !== 2 ||
      !models.every((model, i) => isOperatorTarget(g.targets[i]) && g.targets[i]!.selector === model)) return ["targets"];
  const [base, other] = g.targets;
  const reasons: string[] = [];
  if (g.approved !== true || !Number.isSafeInteger(now) || !Number.isSafeInteger(g.expiresAtMs) ||
      g.expiresAtMs <= now || g.effort !== "low" || g.suiteVersion !== suiteVersion) reasons.push("policy");
  if (base.provider !== "openai" || base.accountKind !== "subscription" || base.runAs !== "plane" ||
      !sameOperatorTarget({ ...other, selector: base.selector }, base) ||
      !isOperatorTarget(probe.scope) || !sameOperatorTarget(probe.scope, base)) reasons.push("scope");
  if (probe.cacheRevision !== base.runtimeRevision) reasons.push("runtime-mismatch");
  if (!positive(g.dailyRequests) || g.dailyRequests < requests || g.maxUsd !== 0 ||
      g.minimumPairs !== cases.length || !(Number.isFinite(g.minimumPassRate) && g.minimumPassRate > 0 && g.minimumPassRate <= 1) ||
      !positive(g.maxP95Ms)) reasons.push("suite-limits");
  if (!positive(g.dailyQuotaBps) || g.dailyQuotaBps > 10000 || !positive(g.maxQuotaBpsPerRequest) ||
      g.maxQuotaBpsPerRequest * requests > g.dailyQuotaBps ||
      !positive(probe.enforcedQuotaBpsPerRequest) || probe.enforcedQuotaBpsPerRequest > g.maxQuotaBpsPerRequest ||
      probe.quotaRemainingBps === null || !Number.isSafeInteger(probe.quotaRemainingBps) || probe.quotaRemainingBps > 10000 ||
      probe.quotaRemainingBps < remaining * g.maxQuotaBpsPerRequest) reasons.push("quota");
  if (probe.reportsEffort !== true) reasons.push("reported-effort");
  const batch = probe.batch;
  try {
    const first = discoverOperatorModels(batch);
    if (Date.parse(first.asOf) > now) return [...reasons, "future-discovery"];
    const scan = discoverOperatorModels({ ...batch as object, asOf: new Date(now).toISOString() });
    for (const target of g.targets) {
      const row = [...scan.added, ...scan.unchanged].find(r => sameOperatorTarget(target, r.target));
      const status = row ? operatorEvidence(target, row.observations, now, "low") : "absent";
      if (status !== "verified") reasons.push(target.selector + " " + status);
    }
  } catch { reasons.push("invalid-discovery"); }
  return reasons;
}

const digest = (input: unknown) => createHash("sha256").update(jcs(input)).digest("hex");
const day = (now: number) => new Date(now).toISOString().slice(0, 10);

// Dedicated persistent lab ledger only. Commit the entire pair before the first
// launch. An interruption consumes the full reservation. No automatic retries.
function hold(db: Database.Database, g: PilotGrant, date: string, key: string) {
  if (db.inTransaction) throw new Error("Pilot requires an independent transaction");
  db.exec(`CREATE TABLE IF NOT EXISTS codex_pilot_holds(
    id TEXT PRIMARY KEY, day TEXT NOT NULL, account TEXT NOT NULL, requests INTEGER NOT NULL, quota INTEGER NOT NULL)`);
  const account = digest([g.targets[0].provider, g.targets[0].accountGroup]);
  return db.transaction(() => {
    if (db.prepare("SELECT 1 FROM codex_pilot_holds WHERE id=?").get(key)) return "already-reserved";
    const used = db.prepare(`SELECT coalesce(sum(requests),0) calls, coalesce(sum(quota),0) quota
      FROM codex_pilot_holds WHERE day=? AND account=?`).get(date, account) as { calls: number; quota: number };
    const quota = requests * g.maxQuotaBpsPerRequest;
    if (used.calls + requests > g.dailyRequests || used.quota + quota > g.dailyQuotaBps) return "daily-cap";
    db.prepare("INSERT INTO codex_pilot_holds VALUES(?,?,?,?,?)").run(key, date, account, requests, quota);
    return null;
  }).immediate();
}

/** No production transport is registered. Recheck the grant and both targets
 * for each step. Never output a provider response, a prompt or a credential. */
export async function runCodexPilot(db: Database.Database, grant: () => PilotGrant, transport: PilotTransport,
  clock: () => number = Date.now) {
  const g = structuredClone(grant());
  let probe = transport.inspect();
  const start = clock();
  const trials: OperatorTrial[] = [];
  const stop = (...blockers: string[]) => ({ blockers, trials, comparison: null });
  const blockers = pilotBlockers(g, probe, start);
  if (blockers.length) return stop(...blockers);
  const date = day(start);
  const key = digest([date, g.targets, suiteVersion, g.effort]);
  const refusal = hold(db, g, date, key);
  if (refusal) return stop(refusal);
  for (const [i, [fixtureId, prompt, expected]] of cases.entries()) {
    for (const target of i % 2 ? [...g.targets].reverse() : g.targets) {
      probe = transport.inspect();
      const current = grant();
      const now = clock();
      if (day(now) !== date || now < start || jcs(current) !== jcs(g)) return stop("policy-changed");
      const failed = pilotBlockers(g, probe, now, requests - trials.length);
      if (failed.length) return stop(...failed);
      const deadlineMs = Math.min(now + g.maxP95Ms, g.expiresAtMs, Date.parse(date + "T00:00:00Z") + 86400000);
      let reply: Reply;
      try {
        reply = await transport.run({ model: target.selector, effort: "low", prompt, deadlineMs, maxQuotaBps: g.maxQuotaBpsPerRequest });
      } catch { return stop("transport-error"); }
      const end = clock();
      if (reply.status !== "ok") return stop(reply.status);
      if (end >= deadlineMs || end < now) return stop("deadline");
      if (reply.resolvedModel !== target.selector || reply.reportedEffort !== g.effort) return stop("unconfirmed-execution");
      const outcome = reply.answer.trim() === expected ? "passed" : "failed";
      const t: OperatorTrial = {
        version: 1, trialId: digest([key, target.selector, fixtureId]), target, suiteVersion, fixtureId,
        taskKind: "coding", requestedEffort: g.effort, reportedEffort: reply.reportedEffort,
        resolvedModel: reply.resolvedModel, latencyMs: end - now, outcome, verification: outcome,
        tokens: null, quotaUsedPercent: null, costUsd: null,
      };
      if (!isOperatorTrial(t)) return stop("invalid-trial");
      trials.push(t);
    }
  }
  probe = transport.inspect();
  const final = grant();
  const end = clock();
  if (day(end) !== date || jcs(final) !== jcs(g)) return stop("policy-changed");
  const stale = pilotBlockers(g, probe, end, 0);
  if (stale.length) return stop(...stale);
  const [baseline, challenger] = models.map(selector => ({ selector, resolvedModel: selector,
    attempts: trials.filter(t => t.target.selector === selector) }));
  const comparison = compareLab({ target: g.targets[0], baseline: baseline!, challenger: challenger!,
    batch: probe.batch, taskKind: "coding", effort: "low", fixtures: cases.map(c => c[0]), suiteVersion,
    limits: { maxRequests: requests, maxUsd: 0, minimumPairs: g.minimumPairs, minimumPassRate: g.minimumPassRate, maxP95Ms: g.maxP95Ms },
  }, end);
  return { blockers: comparison.blockers, trials, comparison };
}
