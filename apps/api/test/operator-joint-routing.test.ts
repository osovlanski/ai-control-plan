import { expect, it } from "vitest";
import { replayJointRoute, type JointRouteInput } from "../src/modules/operator-joint-routing.js";
import { route } from "../src/modules/router.js";
import { jointFixture } from "./fixtures/operator-joint-routing.js";

it("ranks across assistants without changing the incumbent, inputs or evidence order", () => {
  const input = jointFixture();
  const before = structuredClone(input);
  const replay = replayJointRoute(input);
  expect(replay).toMatchObject({
    mode: "shadow", taskKind: "coding", incumbent: { chosen: "fake-claude" },
    proposed: { target: input.inventory[1]!.target, effort: "high", estimatedUsd: null },
    alternatives: [{ target: input.inventory[0]!.target, effort: null }], exclusions: [],
  });
  expect(replay.incumbent).toEqual(route({
    ...input.request, profile: input.intent.profile, needsRepo: false,
  }, input.assistants));
  expect(replay.proposed!.score).toBeGreaterThan(replay.alternatives[0]!.score);
  expect(replay.proposed!.reasons).toContain("1/1 verified trials");
  expect(input).toEqual(before);
  input.proposals.reverse();
  input.observations.reverse();
  input.trials.reverse();
  expect(replayJointRoute(input)).toEqual(replay);
});

it("ranks distinct efforts for one model and never downgrades without separate evidence and approval", () => {
  const input = jointFixture();
  const trial = { ...input.trials[1]!, trialId: "default", latencyMs: 400, requestedEffort: null, reportedEffort: null };
  const proposal = { ...input.proposals[1]!, approvalRef: "owner-default", evidenceIds: [trial.trialId], effort: null };
  input.trials.push(trial);
  input.proposals.push(proposal);
  input.ownerApprovals.set(proposal.approvalRef, structuredClone(proposal));
  expect(replayJointRoute(input).alternatives[0]).toMatchObject({ target: trial.target, effort: null });
  input.observations[1]!.effortSource = "advertised";
  expect(replayJointRoute(input).proposed).toMatchObject({ target: trial.target, effort: null });
  input.ownerApprovals.delete(proposal.approvalRef);
  expect(replayJointRoute(input).proposed?.target.assistantId).toBe("fake-claude");
});

const blocked: [string, (i: JointRouteInput) => void, string][] = [
  ["assistant pin", i => { i.intent.overrides = { assistantId: i.assistants[0]!.id }; }, "assistant override"],
  ["selector pin", i => { i.intent.overrides = { model: "opus" }; }, "model override"],
  ["quota", i => { i.assistants[1]!.manifest!.core.limits![0]!.usedPercent = 100; }, "quota exhausted"],
  ["policy", i => { i.assistants[1]!.policyFailures = ["read-only"]; }, "read-only"],
  ["account catalog", i => { i.assistants[1]!.modelFailures = new Map([["fake-coder", "unavailable"]]); }, "unavailable"],
  ["missing approval", i => { i.ownerApprovals.delete("owner-trial-2"); }, "not approved for current scope"],
  ["wrong approval", i => { i.ownerApprovals.get("owner-trial-2")!.effort = null; }, "not approved for current scope"],
  ["expired approval", i => {
    const p = i.proposals[1]!;
    p.expiresAt = new Date(i.nowMs).toISOString();
    i.ownerApprovals.set(p.approvalRef!, structuredClone(p));
  }, "not approved for current scope"],
  ["changed login", i => { i.inventory[1]!.target.loginRevision = "changed"; }, "outside current scope"],
  ["other account", i => { i.observations[1]!.target.accountGroup = "other"; }, "unknown"],
  ["wrong lane", i => { i.observations[1]!.target.runAs = "agent"; }, "unknown"],
  ["stale", i => { i.observations[1]!.expiresAt = new Date(++i.nowMs).toISOString(); }, "unknown"],
  ["missing capacity", i => {
    i.intent.requirements = { minContextTokens: 2048 };
    i.inventory[0]!.contextWindowTokens = 2048;
  }, "context insufficient"],
  ["launch block", i => {
    i.observations[1]!.launch = "blocked";
    i.observations[1]!.blockers = ["approval-mode"];
  }, "blocked"],
  ["future", i => { i.observations[1]!.observedAt = new Date(i.nowMs + 1).toISOString(); }, "unknown"],
  ["CLI-only", i => { i.observations[1]!.launch = "unknown"; }, "unknown"],
  ["fresh denial", i => {
    i.observations.push({ ...i.observations[1]!, evidenceId: "denied", source: "provider-denial", access: "denied" });
  }, "denied"],
  ["advertised effort", i => { i.observations[1]!.effortSource = "advertised"; }, "effort-unverified"],
  ["unreported effort", i => { i.trials[1]!.reportedEffort = null; }, "effort unreported"],
  ["new resolution", i => { i.inventory[1]!.resolvedModel = "new"; }, "unqualified trials"],
  ["other suite", i => { i.trials[1]!.suiteVersion = "suite-2"; }, "unqualified trials"],
  ["failed trial", i => { i.trials[1]!.outcome = i.trials[1]!.verification = "failed"; }, "unqualified trials"],
];

it.each(blocked)("excludes the higher score before ranking for %s", (_, change, reason) => {
  const input = jointFixture();
  change(input);
  const { proposed, exclusions, alternatives } = replayJointRoute(input);
  expect(proposed?.target.assistantId).toBe("fake-claude");
  expect(alternatives).toEqual([]);
  expect(exclusions).toHaveLength(1);
  expect(exclusions[0]!.reasons).toContain(reason);
  expect(exclusions[0]).not.toHaveProperty("score");
});

it("does not substitute a different assistant when a pin fails, or promote under stale policy", () => {
  const input = jointFixture();
  input.intent.overrides = { assistantId: input.assistants[1]!.id };
  input.request.cooldowns.set(input.assistants[1]!.id, "test");
  expect(replayJointRoute(input)).toMatchObject({ proposed: null, alternatives: [], incumbent: { chosen: undefined } });
  input.intent.overrides = {};
  input.request.cooldowns.clear();
  input.policyRevision = "next";
  expect(replayJointRoute(input)).toMatchObject({ proposed: null, alternatives: [], incumbent: { chosen: "fake-claude" } });
});

it("keeps quotas separate from USD estimates and applies the high estimate under a cap", () => {
  const input = jointFixture();
  input.request.preferLowerCost = true;
  input.assistants[0]!.cost = { selector: "opus", estimate: {
    typicalUsd: 0.1, highUsd: 0.2, pricingVersion: "fixture", runIds: ["fake"],
  } };
  expect(replayJointRoute({ ...input, remainingUsd: 1 }).proposed).toBeNull();
  const approved = input.ownerApprovals.get("owner-trial-1")!;
  for (const row of [input.inventory[0]!, input.trials[0]!, input.observations[0]!, input.proposals[0]!, approved]) {
    row.target.accountKind = "api";
  }
  expect(replayJointRoute(input).proposed?.estimatedUsd).toBe(0.1);
  for (const remainingUsd of [null, 0, 0.19, NaN, Infinity]) {
    expect(replayJointRoute({ ...input, remainingUsd }).proposed).toBeNull();
  }
  input.remainingUsd = 0.2;
  expect(replayJointRoute(input).proposed?.estimatedUsd).toBe(0.1);
  input.assistants[0]!.cost.estimate!.highUsd = -1;
  expect(replayJointRoute(input).proposed).toBeNull();
});

it("binds approvals to the classified task kind and falls back to canonical order on ties", () => {
  const input = jointFixture();
  input.intent.goal = "Review the module";
  expect(replayJointRoute(input)).toMatchObject({ taskKind: "review", proposed: null });
  input.intent.goal = "Fix the bug";
  input.trials[0]!.latencyMs = input.trials[1]!.latencyMs;
  const tied = replayJointRoute(input);
  expect(tied.proposed?.score).toBe(tied.alternatives[0]!.score);
  input.proposals.reverse();
  expect(replayJointRoute(input)).toEqual(tied);
});

it("rejects ambiguous trials or malformed denials before replay", () => {
  const input = jointFixture();
  expect(() => replayJointRoute({ ...input, trials: [...input.trials, ...input.trials] })).toThrow(/Ambiguous/);
  input.observations[1]!.access = "denied";
  expect(() => replayJointRoute(input)).toThrow(/Invalid/);
});
