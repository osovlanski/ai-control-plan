import { expect, it } from "vitest";
import { replayJointRoute } from "../src/modules/operator-joint-routing.js";
import { jointFixture } from "./fixtures/operator-joint-routing.js";

function withFable(selector: string) {
  const input = jointFixture();
  for (const group of [input.inventory, input.trials, input.observations, input.proposals]) {
    group[0]!.target.selector = selector;
  }
  input.assistants[0]!.manifest!.core.models[0]!.id = selector;
  input.inventory[0]!.resolvedModel = input.trials[0]!.resolvedModel = "claude-fable-5-2";
  input.ownerApprovals = new Map(input.proposals.map(p => [p.approvalRef!, structuredClone(p)]));
  return input;
}

it("prioritizes future evaluation for quality without inventing an available target", () => {
  const input = jointFixture();
  input.intent.profile = "best-quality";
  expect(replayJointRoute(input).futureCandidates).toEqual([{
    family: "claude-fable", purpose: "quality-evaluation", priority: "high", state: "not-in-inventory",
  }]);
  input.intent.profile = "fastest";
  expect(replayJointRoute(input).futureCandidates[0]?.priority).toBe("normal");
});

it.each(["fable", "claude-fable-5-1", "claude-fable-5-2", "claude-fable-5-2-20261210", "default"])(
  "separates discovery, approval and measured rank for %s", selector => {
    const input = withFable(selector);
    const ranked = replayJointRoute(input);
    expect(ranked.futureCandidates).toEqual([]);
    expect(ranked.proposed?.target.provider).toBe("openai");
    expect(ranked.alternatives[0]?.target.selector).toBe(selector);
    input.trials[0]!.latencyMs = 10;
    expect(replayJointRoute(input).proposed?.target.selector).toBe(selector);
    input.ownerApprovals.clear();
    expect(replayJointRoute(input)).toMatchObject({ proposed: null, futureCandidates: [{ state: "excluded" }] });
    input.proposals = [];
    if (selector !== "default") input.inventory[0]!.resolvedModel = null;
    expect(replayJointRoute(input)).toMatchObject({ proposed: null, futureCandidates: [{ state: "awaiting-qualification" }] });
  },
);

it.each(["workspace", "runAs", "provider"] as const)("ignores out-of-scope %s", field => {
  const input = withFable("fable");
  Object.assign(input.inventory[0]!.target, { [field]: { workspace: "other", runAs: "agent", provider: "openai" }[field] });
  expect(replayJointRoute(input).futureCandidates[0]?.state).toBe("not-in-inventory");
});

it("cannot transfer evidence to an explicit model id", () => {
  const input = withFable("claude-fable-5-2");
  input.observations[0]!.target.selector = "fable";
  expect(replayJointRoute(input).futureCandidates[0]?.state).toBe("excluded");
});
