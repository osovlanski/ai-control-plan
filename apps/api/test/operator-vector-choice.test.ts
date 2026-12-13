import { expect, it } from "vitest";
import { compareSubtask, vectorTargetId, type LabVector } from "../src/modules/operator-vector-choice.js";
import { replayJointRoute } from "../src/modules/operator-joint-routing.js";
import { vectorFixture } from "./fixtures/operator-vector-choice.js";
import { jointFixture } from "./fixtures/operator-joint-routing.js";

it("changes the tradeoff per child while keeping incumbent and Fable unchanged", () => {
  const { input, vectors, policy } = vectorFixture();
  const base = replayJointRoute(input);
  const original = structuredClone(input);
  const result = compareSubtask(input, vectors, policy);
  expect(result).toMatchObject({ mode: "shadow", incumbent: base.incumbent, futureCandidates: base.futureCandidates });
  expect(result.proposed?.target.provider).toBe("gemini");
  expect(result.proposed?.contributions.latency).toBe(0);
  expect(result.alternatives[0]?.target.provider).toBe("bedrock-direct");
  for (const override of [{ minQuality: 1 }, { maxP95Ms: 1000 }, { weights: { ...policy.weights, latency: 5 } }]) {
    expect(compareSubtask(input, vectors, { ...policy, ...override }).proposed?.target.provider).toBe("bedrock-direct");
  }
  expect(input).toEqual(original);
});

it.each<Partial<LabVector>>([
  { quality: null }, { p95Ms: NaN }, { costUsd: null }, { safety: "unknown" }, { safety: "fail" },
  { suite: "another" }, { answers: 11 }, { reliability: null }, { reliability: 0.6 }, { windows: 1 },
  { answers: 7, availability: 0.7 }, { targetId: "other" },
])("rejects unqualified or incomplete vectors %j", patch => {
  const { input, vectors, policy } = vectorFixture();
  expect(compareSubtask(input, vectors.map(v => ({ ...v, ...patch })), policy).proposed).toBeNull();
});

it("honors explicit effort, approval, launch, quota and policy gates even for perfect vectors", () => {
  const input = jointFixture();
  const { vectors, policy } = vectorFixture();
  const v = { ...vectors[0]!, targetId: vectorTargetId(input.proposals[1]!, input.inventory[1]!.resolvedModel!) };
  const run = () => compareSubtask(input, [v], policy).proposed;
  expect(run()?.effort).toBe("high");
  input.trials[1]!.reportedEffort = null;
  expect(run()).toBeNull();
  input.trials[1]!.reportedEffort = "high";
  input.observations[1]!.launch = "unknown";
  expect(run()).toBeNull();
  input.observations[1]!.launch = "supported";
  input.assistants[1]!.policyFailures = ["approval mode"];
  expect(run()).toBeNull();
  input.assistants[1]!.policyFailures = [];
  input.assistants[1]!.manifest!.core.limits![0]!.usedPercent = 100;
  expect(run()).toBeNull();
  input.assistants[1]!.manifest!.core.limits![0]!.usedPercent = 0;
  expect(run()?.effort).toBe("high");
  input.ownerApprovals.clear();
  expect(run()).toBeNull();
});

it("rejects ambiguous vectors and malformed policy, allows unpriced work only with cost disabled", () => {
  const { input, vectors, policy } = vectorFixture();
  expect(compareSubtask(input, [...vectors, ...vectors], policy).proposed).toBeNull();
  policy.weights.cost = 0;
  expect(compareSubtask(input, vectors.map(v => ({ ...v, costUsd: null })), policy).proposed?.target.provider)
    .toBe("bedrock-direct");
  policy.weights.latency = -1;
  expect(() => compareSubtask(input, vectors, policy)).toThrow("Invalid subtask policy");
});

it("checks mandatory outcomes and vector freshness independently of an active approval",()=>{
  const {input,vectors,policy} = vectorFixture();
  const pick = (patch: Partial<LabVector>) =>
    compareSubtask(input,vectors.map(v=>({...v,...patch})),policy).proposed;
  expect(pick({observedAtMs:input.nowMs,expiresAtMs:input.nowMs+1})).not.toBeNull();
  expect(pick({observedAtMs:input.nowMs+1})).toBeNull();
  expect(pick({expiresAtMs:input.nowMs})).toBeNull();
  expect(pick({observedAtMs:null,expiresAtMs:null})).toBeNull();
  expect(pick({mandatory:"unknown"})).toBeNull();
  expect(pick({mandatory:"fail",optionalScore:1})).toBeNull();
});
