import { createHash } from "node:crypto";
import { jcs } from "@agent-plane/core";
import type Database from "better-sqlite3";
import { discoverOperatorModels } from "../modules/operator-model-discovery.js";
import { runOfflineLab, syntheticFixture, type OfflinePolicy } from "./offline.js";

/** One independently approved scope per invocation, sharing the lab's daily workspace ledger. */
export function runDiscoveryLab(
  db: Database.Database, input: unknown, policy: OfflinePolicy, nowMs: number, requestedEffort: string | null = null,
) {
  const snapshot = discoverOperatorModels(input);
  const asOf = new Date(nowMs).toISOString();
  if (nowMs < Date.parse(snapshot.asOf)) throw new Error("Trial predates discovery");

  // Replay the original sanitized batch, not just the previously current rows.
  // A denial may have taken effect, or an advertisement expired, since discovery.
  const current = asOf === snapshot.asOf ? snapshot : discoverOperatorModels({ ...input as object, asOf });
  const rows = [...current.added, ...current.unchanged];
  const targets = rows.map(row => row.target);
  if ([...targets, ...current.removed].some(target => target.workspace !== policy.scope.target.workspace)) {
    throw new Error("Discovery workspace mismatch");
  }
  const cases = targets.map(target => {
    const scope = { target, ...syntheticFixture, requestedEffort };
    // Diff membership, ordering and evidence refreshes must not buy a second trial.
    const trialId = createHash("sha256").update(jcs([asOf.slice(0, 10), scope])).digest("hex");
    return { ...scope, trialId };
  });
  const observations = rows.flatMap(row => row.observations);
  const results = runOfflineLab(db, cases, observations, policy, nowMs);
  return { mode: "offline", asOf, removed: current.removed, unsupportedProviders: current.unsupportedProviders, results };
}
