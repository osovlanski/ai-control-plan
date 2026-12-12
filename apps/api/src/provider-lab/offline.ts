import {
  isOperatorObservation, isOperatorTarget, isOperatorTrial, operatorEvidence, sameOperatorTarget,
  type OperatorTrial,
} from "@agent-plane/core";
import type Database from "better-sqlite3";

type Scope = Pick<OperatorTrial, "target" | "requestedEffort" | "taskKind" | "suiteVersion" | "fixtureId">;
export type OfflineCase = Scope & { trialId: string };
export interface OfflinePolicy {
  approved: boolean;
  scope: Scope;
  expiresAtMs: number;
  dailyRequests: number;
  dailySpendMicros: number;
}

// The only permitted data is the synthetic coding fixture. The simulated hold
// is in micro-USD and is never reported as a measured cost or subscription use.
export const syntheticFixture = { taskKind: "coding", suiteVersion: "suite-1", fixtureId: "fixture-1" };
export const holdMicros = 1000;

function permitted(trial: OperatorTrial, policy: OfflinePolicy, nowMs: number) {
  const scope = policy.scope;
  return policy.approved === true && nowMs < policy.expiresAtMs &&
    sameOperatorTarget(scope.target, trial.target) && scope.requestedEffort === trial.requestedEffort &&
    scope.taskKind === trial.taskKind && scope.suiteVersion === trial.suiteVersion && scope.fixtureId === trial.fixtureId &&
    trial.taskKind === syntheticFixture.taskKind && trial.suiteVersion === syntheticFixture.suiteVersion &&
    trial.fixtureId === syntheticFixture.fixtureId;
}

function pending(input: OfflineCase): OperatorTrial {
  const trial = {
    ...input, version: 1, outcome: "skipped", verification: "unknown", resolvedModel: null,
    reportedEffort: null, latencyMs: null, tokens: null, quotaUsedPercent: null, costUsd: null,
  };
  if (!isOperatorTrial(trial)) throw new Error("Invalid offline lab case");
  return trial;
}

type FakeReply = { status: 200; answer: number } | { status: 429 } | { status: "timeout" };

// Synthetic task: implement add(2, 3). Only the verifier decides whether it passed.
function verify(trial: OperatorTrial, reply: FakeReply) {
  if (reply.status === 429) {
    trial.outcome = "failed";
    return "rate-limited";
  }
  if (reply.status === "timeout") {
    trial.outcome = "timed-out";
    return "timed-out";
  }
  trial.outcome = trial.verification = reply.answer === 5 ? "passed" : "failed";
  return trial.outcome;
}

/** Use a dedicated scratch database. No Plane tables, provider adapters or live mode. */
export function runOfflineLab(
  db: Database.Database, cases: readonly OfflineCase[], observations: readonly unknown[],
  policy: OfflinePolicy, nowMs: number, reply: FakeReply = { status: 200, answer: 5 },
) {
  // Validate the entire batch before the first claim. Dropping a malformed
  // denial while accepting a positive would change the decision.
  if (!Array.isArray(observations) || !Array.from(observations).every(isOperatorObservation) ||
      !isOperatorTarget(policy.scope.target) || !Number.isFinite(policy.expiresAtMs) ||
      ![policy.dailyRequests, policy.dailySpendMicros].every(n => Number.isSafeInteger(n) && n >= 0)) {
    throw new Error("Invalid offline lab evidence or policy");
  }
  const trials = Array.from(cases, pending);
  const day = new Date(nowMs).toISOString().slice(0, 10);
  const { workspace, provider, accountGroup, accountKind } = policy.scope.target;
  const account = JSON.stringify([provider, accountGroup, accountKind]);
  db.exec(`CREATE TABLE IF NOT EXISTS offline_claims (
    workspace TEXT, day TEXT, trial_id TEXT, account TEXT, micros INTEGER, result TEXT,
    PRIMARY KEY(workspace, day, trial_id)
  )`);

  // Commit the hold before evaluation. An interrupted attempt remains charged
  // and cannot be replayed, even if another process opens the same ledger.
  const reserve = db.transaction((trialId: string) => {
    if (db.prepare("SELECT 1 FROM offline_claims WHERE workspace=? AND day=? AND trial_id=?")
      .get(workspace, day, trialId)) return "already-claimed";
    if (db.prepare("SELECT 1 FROM offline_claims WHERE workspace=? AND day=? AND account=? AND result='rate-limited'")
      .get(workspace, day, account)) return "account-deferred";
    const used = db.prepare(`SELECT COUNT(*) requests, COALESCE(SUM(micros), 0) spend
      FROM offline_claims WHERE workspace=? AND day=?`).get(workspace, day) as { requests: number; spend: number };
    if (used.requests >= policy.dailyRequests) return "request-budget";
    if (used.spend + holdMicros > policy.dailySpendMicros) return "spend-budget";
    db.prepare("INSERT INTO offline_claims(workspace, day, trial_id, account, micros) VALUES (?, ?, ?, ?, ?)")
      .run(workspace, day, trialId, account, holdMicros);
    return null;
  });

  return trials.map(trial => {
    const evidence = operatorEvidence(trial.target, observations, nowMs, trial.requestedEffort);
    if (evidence === "denied") trial.outcome = "denied";
    const exclusion = evidence !== "verified" ? evidence :
      !permitted(trial, policy, nowMs) ? "not-approved" : reserve.immediate(trial.trialId);
    if (exclusion) return { trial, reason: exclusion, reservedMicros: 0 };

    const reason = verify(trial, reply);
    db.prepare("UPDATE offline_claims SET result=? WHERE workspace=? AND day=? AND trial_id=?")
      .run(reason, workspace, day, trial.trialId);
    return { trial, reason, reservedMicros: holdMicros };
  });
}
