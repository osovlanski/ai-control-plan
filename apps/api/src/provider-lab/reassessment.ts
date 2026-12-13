import { createHash } from "node:crypto";
import {
  isOperatorObservation, isOperatorProposal, isOperatorTarget, isOperatorTrial, jcs,
  operatorEvidence, sameOperatorTarget, type OperatorObservation, type OperatorProposal,
  type OperatorTarget, type OperatorTrial,
} from "@agent-plane/core";
import { vectorTargetId } from "../modules/operator-vector-choice.js";
import { assessVector, type LabLimits, type LabReport } from "./lab-vector.js";

export interface Reassessment {
  target: OperatorTarget;
  resolvedModel: string | null;
  effort: string | null;
  taskKind: string;
  suite: string;
  // Trusted lab snapshot for this selector's previous resolution and runtime.
  previous?: {
    proposal: OperatorProposal;
    resolvedModel: string;
    report: LabReport;
    limits: LabLimits;
    measuredAtMs: number;
    expiresAtMs: number;
  };
  // Existing independent evidence of recovery. Never start a probe here.
  recovery?: { trial: OperatorTrial; observedAtMs: number; expiresAtMs: number };
}

const id = (v: string) => typeof v === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,95}$/.test(v);
const model = (v: string | null) => typeof v === "string" && v.split("/").length <= 4 && v.split("/").every(id);
const validTime = (n: number) => Number.isSafeInteger(n) && n >= 0;

function recovered(item: Reassessment, nowMs: number) {
  const { recovery, previous, target, resolvedModel, taskKind, suite, effort } = item;
  if (!recovery || !previous) return false;
  const { trial, observedAtMs, expiresAtMs } = recovery;
  return validTime(observedAtMs) && validTime(expiresAtMs) &&
    previous.measuredAtMs < observedAtMs && observedAtMs <= nowMs && nowMs < expiresAtMs &&
    isOperatorTrial(trial) && !previous.proposal.evidenceIds.includes(trial.trialId) &&
    trial.outcome === "passed" && sameOperatorTarget(trial.target, target) &&
    trial.resolvedModel === resolvedModel && trial.taskKind === taskKind && trial.suiteVersion === suite &&
    trial.requestedEffort === effort && trial.reportedEffort === effort;
}

function review(item: Reassessment, records: readonly OperatorObservation[], nowMs: number) {
  const { target, resolvedModel, effort, suite, taskKind, previous } = item;
  if (!isOperatorTarget(target) || !id(suite) || !id(taskKind) || !(effort === null || id(effort))) {
    throw new Error("Invalid reassessment scope");
  }
  const evidence = operatorEvidence(target, records, nowMs, effort);
  const triggers: string[] = [];
  let verdict: string[] = [];
  if (!previous) triggers.push("new-target");
  else {
    const { proposal, report, measuredAtMs, expiresAtMs } = previous;
    if (!isOperatorProposal(proposal) || !model(previous.resolvedModel) ||
        !sameOperatorTarget({ ...proposal.target, runtimeRevision: target.runtimeRevision }, target) ||
        proposal.effort !== effort || proposal.taskKind !== taskKind || report.suite !== suite ||
        report.targetId !== vectorTargetId(proposal, previous.resolvedModel) ||
        !validTime(measuredAtMs) || !validTime(expiresAtMs) || measuredAtMs > nowMs || measuredAtMs >= expiresAtMs) {
      throw new Error("Incompatible lab history");
    }
    verdict = assessVector(report, previous.limits);
    if (target.runtimeRevision !== proposal.target.runtimeRevision) triggers.push("runtime-changed");
    if (resolvedModel && resolvedModel !== previous.resolvedModel) triggers.push("model-changed");
    if (nowMs >= expiresAtMs) triggers.push("expired");
    if (!triggers.length && !verdict.includes("quality-failed")) {
      if (verdict.includes("availability-blocked")) {
        if (recovered(item, nowMs)) triggers.push("availability-recovered");
      } else if (verdict.includes("insufficient-evidence")) triggers.push("insufficient-evidence");
    }
  }
  // Never carry eligibility, positive scores or approvals across revisions.
  const blocked = evidence !== "verified" ? evidence : !model(resolvedModel) ? "unresolved" :
    verdict.includes("safety-fail") ? "safety-fail" : null;
  const key = createHash("sha256").update(jcs([target, resolvedModel, effort, taskKind, suite,
    previous?.report.targetId ?? null])).digest("hex");
  return { key, target, resolvedModel, effort, taskKind, suite, verdict, triggers, blocked };
}

/** Pure offline scan. A key requests human review only and never reserves a trial. */
export function reassessLab(
  items: readonly Reassessment[], records: readonly OperatorObservation[], nowMs: number,
  acknowledged: ReadonlySet<string> = new Set(),
) {
  if (!validTime(nowMs) || !records.every(isOperatorObservation)) throw new Error("Invalid lab snapshot");
  const seen = new Set(acknowledged);
  return items.map(item => {
    const result = review(item, records, nowMs);
    const status = result.blocked ? "blocked" : !result.triggers.length ? "hold" :
      seen.has(result.key) ? "duplicate" : "review";
    if (status === "review") seen.add(result.key);
    return { ...result, status };
  });
}
