import { vectorTargetId, type LabVector, type SubtaskPolicy } from "../../src/modules/operator-vector-choice.js";
import { jointFixture } from "./operator-joint-routing.js";

export function vectorFixture() {
  const input = jointFixture();
  const policy: SubtaskPolicy = {
    minAnswers: 8, minQuality: 0.8, minAvailability: 0.8, minReliability: 0.7,
    costScaleUsd: 0.05, weights: { quality: 1, latency: 0, cost: 2, availability: 1, reliability: 1 },
  };
  // Imaginary future runtimes. All manifests, trials, approvals and measurements are synthetic.
  const vectors = ["bedrock-direct", "gemini"].map((provider, i): LabVector => {
    const selector = i ? "gemini-3.6-flash" : "amazon/ergo-1.0-20261201";
    const proposal = input.proposals[i]!;
    const manifest = input.assistants[i]!.manifest!;
    const trial = input.trials[i]!;
    const obs = input.observations[i]!;
    const item = input.inventory[i]!;
    const target = { ...proposal.target, selector, provider, accountKind: "api" as const };
    manifest.provider = provider;
    manifest.core.models = [{ id: selector }];
    proposal.target = trial.target = obs.target = item.target = target;
    item.resolvedModel = trial.resolvedModel = selector;
    proposal.effort = trial.requestedEffort = trial.reportedEffort = null;
    obs.supportedEfforts = [];
    obs.effortSource = "unknown";
    input.ownerApprovals.set(proposal.approvalRef!, structuredClone(proposal));
    return {
      targetId: vectorTargetId(proposal, selector), suite: input.suite.suiteVersion,
      mandatory: "pass", observedAtMs: input.nowMs, expiresAtMs: input.nowMs + 60000,
      attempts: 20, answers: 20, windows: 2, quality: i ? 0.85 : 1, availability: 1,
      reliability: i ? 0.8 : 1, p95Ms: i ? 25000 : 800, costUsd: i ? 0.005 : 0.1, safety: "pass",
    };
  });
  return { input, vectors, policy };
}
