import type { OperatorObservation, OperatorProposal, OperatorTarget, OperatorTrial } from "../../src/operator-records.js";

export function fakeOperatorRecords() {
  const target: OperatorTarget = {
    version: 1, workspace: "fixture", provider: "anthropic", assistantId: "fake-claude",
    accountGroup: "group-a", accountKind: "subscription", runAs: "agent", selector: "opus",
    loginRevision: "login-1", runtimeRevision: "2.1.322",
  };
  const verified: OperatorObservation = {
    version: 1, target, evidenceId: "run-1", source: "same-login-run",
    observedAt: "2026-12-12T12:00:00.000Z", expiresAt: "2026-12-13T12:00:00.000Z",
    access: "verified", launch: "supported", blockers: [], supportedEfforts: [], effortSource: "unknown",
  };
  const advertised: OperatorObservation = {
    ...verified, evidenceId: "cache-1", source: "cli-cache", access: "unknown", launch: "unknown",
    target: { ...target, provider: "openai", assistantId: "fake-codex", selector: "gpt-6.3-astra",
      runAs: "plane", loginRevision: "login-2", runtimeRevision: "0.177.3" },
    supportedEfforts: ["low", "high", "ultra", "persistent"], effortSource: "advertised",
  };
  const blocked: OperatorObservation = {
    ...advertised, evidenceId: "manifest-1", source: "manifest", launch: "blocked",
    target: { ...advertised.target, runAs: "agent", loginRevision: "absent", runtimeRevision: "absent" },
    blockers: ["approval-mode", "partial-profile", "agent-user"], supportedEfforts: [], effortSource: "unknown",
  };
  const denied: OperatorObservation = {
    ...verified, evidenceId: "denial-1", source: "provider-denial", access: "denied",
  };
  const trial: OperatorTrial = {
    version: 1, target, trialId: "trial-1", resolvedModel: "fake-opus",
    requestedEffort: null, reportedEffort: null, taskKind: "coding", suiteVersion: "suite-1",
    fixtureId: "fixture-1", outcome: "passed", verification: "passed",
    latencyMs: 50, tokens: 40, quotaUsedPercent: null, costUsd: null,
  };
  const proposal: OperatorProposal = {
    version: 1, target, effort: null, taskKind: trial.taskKind, evidenceIds: [trial.trialId],
    policyRevision: "policy-1", reasons: ["passed-suite"], alternatives: [],
    expiresAt: verified.expiresAt, state: "proposed", approvalRef: null,
  };
  return { target, verified, advertised, blocked, denied, trial, proposal };
}
