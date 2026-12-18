import { createHash } from "node:crypto";
import { jcs, sameOperatorTarget, type OperatorProposal } from "@agent-plane/core";
import { replayJointRoute, type JointRouteInput } from "./operator-joint-routing.js";

import type { LabVector } from "@agent-plane/core";
export type { LabVector } from "@agent-plane/core";

export interface SubtaskPolicy {
  minAnswers: number;
  minQuality: number;
  minAvailability: number;
  minReliability: number;
  maxP95Ms?: number;
  costScaleUsd: number;
  weights: Record<"quality" | "availability" | "reliability" | "cost" | "latency", number>;
}

/** Join key, not authentication. Bind to the approved evidence batch and exact execution scope. */
export function vectorTargetId(p: OperatorProposal, resolvedModel: string): string {
  return createHash("sha256").update(jcs([p.target, resolvedModel, p.effort, p.taskKind,
    p.policyRevision, [...p.evidenceIds].sort()])).digest("hex");
}

const nonnegative = (n: number | null): n is number => n !== null && Number.isFinite(n) && n >= 0;
const fraction = (n: number | null): n is number => nonnegative(n) && n <= 1;

export function validateSubtaskPolicy(p: SubtaskPolicy) {
  const w = p.weights;
  const weights = [w.quality, w.availability, w.reliability, w.cost, w.latency];
  const total = weights.reduce((a, b) => a + b, 0);
  if (!Number.isSafeInteger(p.minAnswers) || p.minAnswers < 1 ||
    ![p.minQuality, p.minAvailability, p.minReliability].every(fraction) ||
    (p.maxP95Ms !== undefined && !nonnegative(p.maxP95Ms)) ||
    !nonnegative(p.costScaleUsd) || p.costScaleUsd === 0 ||
    !weights.every(nonnegative) || !Number.isFinite(total) || total === 0) {
    throw new Error("Invalid subtask policy");
  }
  return total;
}

/** One isolated replay per child. Leave the incumbent, replay eligibility and Fable hints intact. */
export function compareSubtask(input: JointRouteInput, vectors: readonly LabVector[], policy: SubtaskPolicy,
  exemptTargets: ReadonlySet<string> = new Set()) {
  const total = validateSubtaskPolicy(policy);
  const base = replayJointRoute(input);
  const { mode, taskKind, incumbent, futureCandidates } = base;
  const exclusions = [...base.exclusions];
  const w = policy.weights;
  const ranked = [];
  for (const choice of [base.proposed, ...base.alternatives]) {
    if (!choice) continue;
    const { target, effort } = choice;
    const proposal = input.proposals.find(p => sameOperatorTarget(p.target, target) && p.effort === effort)!;
    const resolved = input.inventory.find(i => sameOperatorTarget(i.target, target))!.resolvedModel!;
    const key = vectorTargetId(proposal, resolved);
    const matches = vectors.filter(v => v.targetId === key && v.suite === input.suite.suiteVersion);
    const v = matches[0];
    if (!v || matches.length !== 1) {
      exclusions.push({ target, effort, reasons: ["missing or ambiguous vector"] });
      continue;
    }
    const { quality, availability, reliability, p95Ms, costUsd } = v;
    if (!fraction(quality) || !fraction(availability) || !fraction(reliability) ||
        !(p95Ms === null && w.latency === 0 && policy.maxP95Ms === undefined || nonnegative(p95Ms)) ||
        !(costUsd === null && w.cost === 0 || nonnegative(costUsd)) ||
        ![v.attempts, v.answers, v.windows].every(Number.isSafeInteger) || v.windows < 2 ||
        v.windows > v.attempts || v.answers < 1 || v.answers > v.attempts ||
        availability !== v.answers / v.attempts) {
      exclusions.push({ target, effort, reasons: ["incomplete or invalid vector"] });
      continue;
    }
    const reasons = [];
    const { observedAtMs, expiresAtMs } = v;
    if (observedAtMs === null || expiresAtMs === null || !Number.isSafeInteger(observedAtMs) ||
      !Number.isSafeInteger(expiresAtMs) || observedAtMs < 0 || observedAtMs > input.nowMs ||
      input.nowMs >= expiresAtMs) reasons.push("vector outside validity window");
    if (v.mandatory !== "pass") reasons.push("mandatory checks unverified");
    if (v.safety !== "pass" && !(v.safety === "not-applicable" && exemptTargets.has(key))) reasons.push("safety unverified");
    if (v.answers < policy.minAnswers) reasons.push("insufficient answers");
    if (quality < policy.minQuality) reasons.push("quality floor");
    if (availability < policy.minAvailability) reasons.push("availability floor");
    if (reliability < policy.minReliability) reasons.push("reliability floor");
    if (policy.maxP95Ms !== undefined && p95Ms !== null && p95Ms > policy.maxP95Ms) reasons.push("latency limit");
    if (reasons.length) {
      exclusions.push({ target, effort, reasons });
      continue;
    }
    const contributions = {
      quality: quality * (w.quality / total),
      availability: availability * (w.availability / total),
      reliability: reliability * (w.reliability / total),
      latency: p95Ms === null ? 0 : (w.latency / total) / (1 + p95Ms / input.suite.latencyScaleMs),
      cost: costUsd === null ? 0 : (w.cost / total) / (1 + costUsd / policy.costScaleUsd),
    };
    const score = Object.values(contributions).reduce((a, b) => a + b, 0);
    ranked.push({ target, effort, score, contributions, vector: v, estimatedUsd: choice.estimatedUsd });
  }
  // Preserve the owner's lower-cost preference and stable joint ordering on ties.
  ranked.sort((a, b) => (input.request.preferLowerCost
    ? (a.estimatedUsd ?? Infinity) - (b.estimatedUsd ?? Infinity) : 0) || b.score - a.score);
  const [proposed = null, ...alternatives] = ranked;
  return { mode, taskKind, incumbent, proposed, alternatives, exclusions, futureCandidates };
}
