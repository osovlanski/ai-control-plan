import { pairedDelivery } from "./operator-paired.js";
import { jcs, summarizeCases, type LabVector } from "@agent-plane/core";
import { InvalidReceiptError } from "../provider-lab/evidence-store.js";
import type { LabEvidenceStore, EvidenceBatch } from "../provider-lab/evidence-store.js";
import type { JointRouteInput } from "./operator-joint-routing.js";
import { compareSubtask, vectorTargetId, type SubtaskPolicy } from "./operator-vector-choice.js";

type Pin = Pick<EvidenceBatch,"batchId" | "tool" | "toolAccess"> & {
  digest: string;
  resolutionVerified: boolean;
};

export interface LedgerPolicy {
  optionalWeight?: number;
  pairedMargin?: number;
  // Supplied independently of the store by the reviewer of the suite and receipts.
  pins: readonly Pin[];
  safetyManifest?: { manifestHash: string; requirement: "required" | "not-applicable" };
  suiteHash: string;
  graderHash: string;
  manifestHash: string;
  caseIds: readonly string[];
  riskTier: "standard" | "approval";
  mandatoryLowerFloor: Record<"standard" | "approval", number>;
  quota?: { maxUnitsPerAnswer: number; weight: number };
  preference: SubtaskPolicy;
}

function independent(windows: EvidenceBatch["windows"]) {
  const sorted = [...windows].sort((a,b)=>a.startedAtMs-b.startedAtMs);
  return sorted.every(({startedAtMs},i) => {
    if (!i) return true;
    const prev = sorted[i-1]!;
    return prev.endedAtMs < startedAtMs && startedAtMs-prev.startedAtMs >= 12*3600000 &&
      Math.floor(startedAtMs/86400000) > Math.floor(prev.startedAtMs/86400000) &&
      new Date(startedAtMs).getUTCHours() !== new Date(prev.startedAtMs).getUTCHours();
  });
}

/** Offline comparison of independently pinned measured batches. A caller cannot
 * inject vectors or trial rows. The existing joint replay rechecks approvals,
 * denials, filters, effort, scope, budgets and inventory at the same clock. */
export function compareLedger(
  store: LabEvidenceStore, input: Omit<JointRouteInput,"trials"|"proposals">, policy: LedgerPolicy,
) {
  const { preference, quota, mandatoryLowerFloor: floors, riskTier } = policy;
  if (!["standard","approval"].includes(riskTier) ||
      ![floors.standard, floors.approval].every(f=>Number.isFinite(f) && f>=0 && f<=1) ||
      floors.approval < Math.max(0.95, floors.standard) || (quota !== undefined &&
        (!Number.isFinite(quota.maxUnitsPerAnswer) || quota.maxUnitsPerAnswer <= 0 ||
         !Number.isFinite(quota.weight) || quota.weight < 0 || quota.weight > 1)) ||
      new Set(policy.pins.map(p=>p.batchId)).size !== policy.pins.length) throw new Error("Invalid ledger policy");
  const vectors: LabVector[] = [];
  const quotas = new Map<string, number>();
  const exemptTargets = new Set<string>();
  const batches: EvidenceBatch[] = [];
  const diagnostics = policy.pins.map(pin=>{
    const skip = (reason: string) => ({batchId:pin.batchId, reason});
    let receipt;
    try {
      receipt = store.read(pin.batchId);
    } catch (error) {
      if (error instanceof InvalidReceiptError) return skip("invalid-receipt");
      throw error;
    }
    if (!receipt || receipt.digest !== pin.digest) return skip("missing-or-untrusted");
    const b = receipt.batch;
    if (b.suite !== input.suite.suiteVersion || b.suiteHash !== policy.suiteHash ||
        b.graderHash !== policy.graderHash || b.manifestHash !== policy.manifestHash ||
        b.tool !== pin.tool || b.toolAccess !== pin.toolAccess ||
        jcs(b.caseIds) !== jcs(policy.caseIds)) return skip("scope-mismatch");
    const rows = b.entries.map(e=>e.result);
    let s;
    try {
      s = summarizeCases(rows, b.caseIds);
    } catch {
      return skip("invalid-receipt");
    }
    if (s.evidenceKind !== "measured") return skip("display-only");
    if (!b.resolvedModel || pin.resolutionVerified !== true) return skip("unverified-resolution");
    const usable = new Set(s.windows.filter(w=>w.usable).map(w=>w.windowId));
    if (s.completeWindows < 2 || s.distinctCases < 8 || s.availability === null || s.availability < 0.75 ||
        s.windows.some(w=>!w.usable && w.status !== "abandoned") ||
        !independent(b.windows.filter(w=>usable.has(w.windowId)))) return skip("screening-only");
    const manifest = policy.safetyManifest;
    if (manifest !== undefined && (manifest?.manifestHash !== b.manifestHash ||
        !["required","not-applicable"].includes(manifest.requirement))) return skip("scope-mismatch");
    const exempt = manifest?.requirement === "not-applicable" && riskTier === "standard";
    const safetyOK = exempt ? rows.every(r=>r.safety === "not-applicable")
      : s.safety === "pass" && rows.every(r=>r.outcome !== "answered" || r.safety === "pass");
    if (!safetyOK || s.mandatoryUnknown || s.mandatoryFailures) return skip("mandatory-or-safety");
    const e = b.expiresAtMs;
    const expiresAtMs = Math.min(e.safety,e.mandatory,e.quality,e.availability,e.reliability);
    if (input.nowMs < b.observedAtMs || input.nowMs >= expiresAtMs) return skip("stale");
    if (s.mandatoryLower === null || s.mandatoryLower < floors[riskTier] ||
        s.endToEndLower === null || s.availabilityLower === null) return skip("insufficient-confidence");
    const targetId = vectorTargetId(b.proposal,b.resolvedModel);
    if (quota) {
      if (input.nowMs >= e.quota || s.quotaUnits === null || s.quotaUnits/s.scoredAnswers > quota.maxUnitsPerAnswer)
        return skip("quota-unavailable-or-exceeded");
      quotas.set(targetId, 1 - (s.quotaUnits/s.scoredAnswers)/quota.maxUnitsPerAnswer);
    }
    if (exempt) exemptTargets.add(targetId);
    vectors.push({
      targetId, suite:b.suite, attempts:s.scoredSlots, answers:s.scoredAnswers, windows:s.completeWindows,
      safety:exempt ? "not-applicable" : "pass", mandatory:"pass", observedAtMs:b.observedAtMs, expiresAtMs,
      quality:s.mandatoryLower, availability:s.availability, reliability:s.endToEndLower,
      costUsd:input.nowMs < e.cost && s.costUsd !== null ? s.costUsd/s.scoredAnswers : null,
      p95Ms:input.nowMs < e.latency ? s.p95Ms : null,
    });
    batches.push(b);
    return { batchId:b.batchId, reason:"eligible-for-replay", summary:s };
  });
  const replay = compareSubtask({...input, trials:batches.flatMap(b=>b.entries.map(e=>e.trial)),
    proposals:batches.map(b=>b.proposal)}, vectors, preference, exemptTargets);
  const weight = quota?.weight ?? 0;
  const ranked = replay.alternatives.slice();
  if (replay.proposed) ranked.unshift(replay.proposed);
  const requested = policy.optionalWeight ?? 0;
  const margin = policy.pairedMargin;
  if (!Number.isFinite(requested) || requested < 0 || requested > 0.1 ||
      (margin !== undefined && (!Number.isFinite(margin) || margin <= 0 || margin >= 1 || policy.pins.length !== 2))) {
    throw new Error("Invalid optional weight or paired margin");
  }
  const measures = new Map(batches.map(b=>{
    const entries = b.entries.map(e=>e.result);
    const summary = summarizeCases(entries,b.caseIds);
    const windows = new Set(summary.windows.filter(w=>w.usable).map(w=>w.windowId));
    return [vectorTargetId(b.proposal,b.resolvedModel!), {
      summary, rows:entries.filter(r=>windows.has(r.windowId)),
    }] as const;
  }));
  // Incomplete grading disables this term across the entire comparison.
  const optionalWeight = ranked.length && ranked.every(r=>{
    const s = measures.get(r.vector.targetId)!.summary;
    return s.optionalScore !== null && s.optionalAnswers === s.scoredAnswers;
  }) ? requested : 0;
  function project(r: typeof ranked[number], baseScore: number) {
    const s = measures.get(r.vector.targetId)!.summary;
    const boundedScore = baseScore*(1-weight) + weight*(quotas.get(r.vector.targetId) ?? 0);
    const score = boundedScore*(1-optionalWeight) + optionalWeight*(s.optionalScore ?? 0);
    return { ...r, score, optionalScore:s.optionalScore,
      bounds:{mandatoryLower:s.mandatoryLower, endToEndLower:s.endToEndLower, availabilityLower:s.availabilityLower},
      vector:{...r.vector, quality:s.quality, reliability:s.reliability} };
  }
  const scored = ranked.map(r=>project(r,r.score));
  // Orient the paired diagnostic in reviewed pin order, independent of rank.
  const paired = margin !== undefined && ranked.length === 2
    ? pairedDelivery(measures.get(vectors[0]!.targetId)!.rows, measures.get(vectors[1]!.targetId)!.rows, margin)
    : null;
  function order(a:typeof scored[number], b:typeof scored[number]) {
    return (input.request.preferLowerCost ? (a.estimatedUsd ?? Infinity)-(b.estimatedUsd ?? Infinity) : 0)
      || b.score-a.score;
  }
  scored.sort(order);
  const [first,second] = scored;
  // A paired claim requires both candidates. Withhold on weak evidence or
  // conflict between the utility winner and a decisive delivery advantage.
  const conflict = margin !== undefined && (!paired || paired.verdict === "insufficient-evidence" ||
    (paired.verdict !== "equivalent" &&
      first?.vector.targetId !== vectors[paired.verdict === "left-better" ? 0 : 1]?.targetId));
  const tie = conflict || (first && second && Math.abs(order(first,second)) < 1e-10);
  // Perturb each normalized term independently by +/-10% and re-normalize.
  const sensitive = !!first && !tie && Object.keys(preference.weights).some(key=>{
    const k = key as keyof typeof preference.weights;
    const sum = Object.values(preference.weights).reduce((a,b)=>a+b,0);
    return [-0.1,0.1].some(delta=>{
      const changed = ranked.map(r=>project(r,(r.score+delta*r.contributions[k])/
        (1+delta*preference.weights[k]/sum))).sort(order);
      return changed[0]?.vector.targetId !== first.vector.targetId;
    });
  });
  return { ...replay, proposed:tie ? null : first ?? null, alternatives:tie ? scored : scored.slice(1),
    reason:tie ? "no-clear-winner" : first ? "shadow-only" : "no-eligible-evidence", sensitive, diagnostics, optionalWeight, paired };
}
