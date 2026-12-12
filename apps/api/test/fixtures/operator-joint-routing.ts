import type { AssistantId, OperatorProposal, OperatorTarget } from "@agent-plane/core";
import { fakeOperatorRecords } from "../../../../packages/core/test/fixtures/operator-records.js";
import type { JointRouteInput } from "../../src/modules/operator-joint-routing.js";
import type { RouteCandidate } from "../../src/modules/router.js";

function assistant(target: OperatorTarget, usedPercent: number, observedAt: string): RouteCandidate {
  const id = target.assistantId as AssistantId;
  const evidence = { source: "runtime-probe" as const, observedAt };
  return { id, enabled: true, manifest: {
    assistantId: id, provider: target.provider, providerDetail: {}, evidence,
    core: {
      models: [{ id: target.selector }], canResume: true, canMcp: true, supportsMidRunInput: true,
      reportsUsage: true, reportsLimits: true, execution: { shell: true, filesystem: true, web: "unknown" },
      auth: { state: "ok" }, limits: [{ ...evidence, window: "5h", usedPercent }],
    },
  } };
}

export function jointFixture(): JointRouteInput {
  const { target, verified, advertised, trial, proposal } = fakeOperatorRecords();
  const claude: OperatorTarget = { ...target, runAs: "plane" };
  const codex = { ...advertised.target, accountGroup: "group-b", selector: "fake-coder" };
  const trials = [
    { ...trial, target: claude, latencyMs: 800 },
    { ...trial, target: codex, trialId: "trial-2", latencyMs: 200,
      resolvedModel: "fake-coder-v1", requestedEffort: "high", reportedEffort: "high" },
  ];
  const proposals = trials.map((t): OperatorProposal => ({
    ...proposal, target: { ...t.target }, effort: t.requestedEffort, evidenceIds: [t.trialId],
    state: "approved", approvalRef: `owner-${t.trialId}`,
  }));
  return {
    workspace: target.workspace, runAs: "plane", nowMs: Date.parse(verified.observedAt),
    policyRevision: proposal.policyRevision,
    intent: { goal: "Implement add(2, 3)", constraints: [], profile: "auto" },
    request: { taskId: "fake-task", repoPathAllowed: true, cooldowns: new Map() },
    assistants: [assistant(claude, 20, verified.observedAt), assistant(codex, 60, verified.observedAt)],
    inventory: trials.map(t => ({ target: { ...t.target }, resolvedModel: t.resolvedModel })),
    observations: [
      { ...verified, target: { ...claude } },
      { ...verified, target: { ...codex }, evidenceId: "run-2", supportedEfforts: ["high"], effortSource: "runtime" },
    ],
    suite: { suiteVersion: trial.suiteVersion, fixtureId: trial.fixtureId, latencyScaleMs: 1000 },
    trials, proposals,
    ownerApprovals: new Map(proposals.map(p => [p.approvalRef!, structuredClone(p)])),
  };
}
