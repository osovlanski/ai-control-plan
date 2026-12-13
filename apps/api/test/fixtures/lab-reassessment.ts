import { fakeOperatorRecords } from "../../../../packages/core/test/fixtures/operator-records.js";
import { vectorTargetId } from "../../src/modules/operator-vector-choice.js";
import { labVectors } from "../../src/provider-lab/lab-vector.js";
import type { Reassessment } from "../../src/provider-lab/reassessment.js";

export function reassessmentFixture(outcome: "passed" | "partial" | "outage" | "incomplete" = "passed") {
  const { target, trial, proposal, verified, denied } = fakeOperatorRecords();
  const now = Date.parse(verified.observedAt) + 100;
  const resolvedModel = trial.resolvedModel!;
  const suite = trial.suiteVersion;
  const samples = ["w1", "w2"].map(windowId => ({
    suite, targetId:vectorTargetId(proposal, resolvedModel), caseId:trial.fixtureId, windowId,
    outcome: outcome === "outage" ? "unavailable" as const : "answered" as const,
    quality: outcome === "outage" ? null : outcome === "partial" ? 0.7 : 1,
    mandatory: outcome === "outage" ? "unknown" as const : "pass" as const, latencyMs: 31000, safety: outcome === "outage" ? "unknown" as const : "pass" as const, costUsd:null,
  }));
  if (outcome === "incomplete") samples.pop();
  const report = labVectors(samples, new Map([[suite, [trial.fixtureId]]]))[0]!;
  const previous = {
    proposal, resolvedModel, report, measuredAtMs:now-50, expiresAtMs:now+50,
    limits:{minAnswers:2,minWindows:2,minQuality:0.8,minAvailability:0.8,minReliability:0.5},
  };
  const item: Reassessment = { target, resolvedModel, taskKind:trial.taskKind, effort:null, suite, previous };
  const recovery = { trial:{ ...trial, trialId:"recovery" }, observedAtMs:now-10, expiresAtMs:now+50 };
  return { item, previous, verified, denied, now, recovery };
}
