import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { jcs } from "@agent-plane/core";
import { labSchedule, outcomes, type LabSchedule, type Outcome } from "./resumable-schedule.js";

import type { AccountCap } from "./account-reservation.js";

interface Budget {
  requests: number;
  dailyRequests: number;
  microUsd: number;
  quotaUnits: number;
  maxMicroUsdPerClaim: number;
  maxQuotaUnitsPerClaim: number;
}

// Supplied independently by the owner-policy reader. Never load from a fixture.
export interface RehearsalGrant {
  approved: true;
  mode: "synthetic";
  scheduleHash: string;
  validFromMs: number;
  expiresAtMs: number;
  budget: Budget;
  account?: AccountCap;
}

interface Simulation {
  outcome: Outcome;
  elapsedMs: number;
  retryAfterMs?: number;
}

export interface RehearsalOptions {
  mode: "synthetic";
  grant: RehearsalGrant;
  simulator: {
    targetHash: string;
    manifestHash: string;
    simulate(slot: Readonly<{slotId:string; caseId:string; family:string; pass:number}>): Simulation;
  };
}

const digest = (value: unknown) => createHash("sha256").update(jcs(value)).digest("hex");
const natural = (n: number) => Number.isSafeInteger(n) && n >= 0;

function capacity(b: Budget) {
  if (!b || ![b.requests,b.dailyRequests,b.microUsd,b.quotaUnits,b.maxMicroUsdPerClaim,b.maxQuotaUnitsPerClaim]
    .every(natural)) return 0;
  // Zero unit ceilings mean a verified zero-charge simulation for that dimension.
  return Math.min(b.requests,
    b.maxMicroUsdPerClaim ? Math.floor(b.microUsd / b.maxMicroUsdPerClaim) : Infinity,
    b.maxQuotaUnitsPerClaim ? Math.floor(b.quotaUnits / b.maxQuotaUnitsPerClaim) : Infinity);
}

/** Execute one synthetic claim. No transport, sleeping, raw output or evidence promotion. */
export function rehearseNext(db: Database.Database, schedule: LabSchedule, now: number, options?: RehearsalOptions) {
  const grant = options?.grant;
  const sim = options?.simulator;
  const result = { evidenceKind:"synthetic" } as const;
  if (options?.mode !== "synthetic" || grant?.mode !== "synthetic" || grant.approved !== true ||
      !natural(now) || !natural(grant.validFromMs) || !natural(grant.expiresAtMs) ||
      now < grant.validFromMs || now >= grant.expiresAtMs || !sim || typeof sim.simulate !== "function" ||
      sim.targetHash !== schedule.targetHash || sim.manifestHash !== schedule.manifestHash ||
      grant.scheduleHash !== digest(schedule)) return { ...result, status:"blocked" } as const;
  const total = capacity(grant.budget);
  if (!total || !grant.budget.dailyRequests) return { ...result, status:"budget" } as const;
  const runner = labSchedule(db, schedule, {
    ...(grant.account === undefined ? {} : {account:{...grant.account,
      maxMicroUsdPerClaim:grant.budget.maxMicroUsdPerClaim, maxQuotaUnitsPerClaim:grant.budget.maxQuotaUnitsPerClaim}}),
    policyHash:digest(grant.budget), total, daily:grant.budget.dailyRequests, expiresAtMs:grant.expiresAtMs,
  });
  const decision = runner.reserve(now);
  if (decision.status !== "reserved") return { ...result, ...decision };
  const {claim, deadlineMs, window, slotId, pass} = decision.reservation;
  const {family, caseId} = schedule.windows[window]!.find(s => s.slotId === slotId)!;
  let outcome: Outcome = "harness-fault", finished = now, delay = 0;
  try {
    const reply = sim.simulate(Object.freeze({slotId,caseId,family,pass}));
    const {elapsedMs, retryAfterMs = 0} = reply;
    if (natural(elapsedMs) && natural(retryAfterMs) && natural(deadlineMs + retryAfterMs) &&
        outcomes.includes(reply.outcome)) {
      finished = Math.min(now + elapsedMs, deadlineMs);
      outcome = finished === deadlineMs && reply.outcome !== "harness-fault" ? "timeout" : reply.outcome;
      delay = retryAfterMs;
    }
  } catch {
    // Never propagate simulator output. A harness fault durably stops this campaign.
  }
  runner.finish(claim, finished, outcome, delay);
  return { ...result, status:"settled", slotId, pass, outcome, finished } as const;
}
