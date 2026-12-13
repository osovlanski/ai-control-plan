import { expect, it } from "vitest";
import { profilePolicy, type OptimizationProfile } from "../src/modules/operator-profiles.js";
import { compareSubtask } from "../src/modules/operator-vector-choice.js";
import { vectorFixture } from "./fixtures/operator-vector-choice.js";

const profiles = ["economy", "balanced", "quality", "fast", "background", "critical"] as const;

it.each(profiles)("%s honors safety, hard limits, disabled price and minimum sample size", name => {
  const { input, vectors, policy } = vectorFixture();
  const baseline = { ...policy, maxP95Ms: 1000, weights: { ...policy.weights, cost: 0 } };
  const before = structuredClone(baseline);
  const selected = profilePolicy(name, baseline);
  expect(selected.weights.cost).toBe(0);
  expect(selected.minAnswers).toBe(baseline.minAnswers);
  expect(selected.minQuality).toBeGreaterThanOrEqual(baseline.minQuality);
  expect(selected.minAvailability).toBeGreaterThanOrEqual(baseline.minAvailability);
  expect(selected.minReliability).toBeGreaterThanOrEqual(baseline.minReliability);
  expect(selected.maxP95Ms).toBe(1000);
  expect(compareSubtask(input, vectors.map(v => ({ ...v, costUsd: null })), selected).proposed?.target.provider)
    .toBe("bedrock-direct");
  vectors[0]!.safety = "fail";
  expect(compareSubtask(input, vectors, selected).proposed).toBeNull();
  const intendedPriceWeight = profilePolicy(name, policy).weights.cost;
  selected.weights.cost = 10;
  expect(baseline).toEqual(before);
  expect(profilePolicy(name, policy).weights.cost).toBeGreaterThan(0);
  expect(profilePolicy(name, policy).weights.cost).toBe(intendedPriceWeight);
});

it("ranks slower lower-cost work differently from latency-sensitive and exact work", () => {
  const { input, vectors, policy } = vectorFixture();
  const choose = (p: OptimizationProfile) => compareSubtask(input, vectors, profilePolicy(p, policy)).proposed;
  for (const name of ["economy", "background"] as const) expect(choose(name)?.target.provider).toBe("gemini");
  for (const name of ["balanced", "quality", "fast", "critical"] as const) {
    expect(choose(name)?.target.provider).toBe("bedrock-direct");
  }
  expect(choose("background")?.contributions.latency).toBe(0);
  vectors[0]!.reliability = 0.99;
  expect(choose("critical")).toBeNull();
  expect(choose("quality")).not.toBeNull();
});

it("rejects malformed policies before overriding weights and thresholds", () => {
  const { policy } = vectorFixture();
  expect(() => profilePolicy("constructor" as OptimizationProfile, policy)).toThrow("Unknown optimization profile");
  expect(() => profilePolicy("critical", { ...policy, minQuality: NaN })).toThrow("Invalid subtask policy");
  policy.weights.cost = -1;
  expect(() => profilePolicy("balanced", policy)).toThrow("Invalid subtask policy");
});
