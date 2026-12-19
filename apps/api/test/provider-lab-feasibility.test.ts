import { expect, it, vi } from "vitest";
import { checkSplit, evaluateKinds, feasibilityReport } from "../src/provider-lab/intake-feasibility.js";
import { fitKinds } from "../src/provider-lab/intake-linear.js";
import { training } from "../src/provider-lab/intake-training.js";

it("rejects normalized overlap, duplicate examples and empty text before fitting", () => {
  expect(() => checkSplit(["Fix CACHE"], ["fix   cache!"])).toThrow("repeated");
  expect(() => checkSplit(["סקור קוד"], ["סקור־קוד"])).toThrow("repeated");
  expect(() => checkSplit(["a", "a"], ["b"])).toThrow("repeated");
  expect(() => checkSplit(["!"], ["a"])).toThrow("Empty");
});

it("uses only training features, handles unknown text and normalizes case", () => {
  const model = fitKinds(training);
  expect(model.predict("")).toBe("general");
  expect(model.predict("東京")).toBe("general");
  expect(model.predict("FIX THE LOGIN REDIRECT LOOP")).toBe("coding");
  expect(model.predict("סקור את מדיניות הגיבויים")).toBe("review");
  expect(model.weightBytes).toBe(model.grams * 4 * Float64Array.BYTES_PER_ELEMENT);
});

it("replays both deadlines offline and exposes losses without changing the baseline", () => {
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected request"));
  try {
    const a = evaluateKinds();
    const b = evaluateKinds();
    expect(a.trainingCount).toBe(64);
    expect(a.trainingDigest).toBe("315d1d51497b8f717a1e4c57e70811bd6932773f47bb2210574dfd1fa2c489eb");
    expect(a.corpusDigest).toBe("ac62665dd69ed78151556d1b5aa36b4be7120ef2c3029abe4b6991cda9085e4c");
    expect(a.results).toEqual(b.results);
    expect(a.results).toMatchObject([
      { total: 18, rules: 8, linear: 18, scoped: 18 },
      { total: 6, rules: 2, linear: 4, scoped: 4 },
      { total: 16, rules: 13, linear: 11, scoped: 13 },
    ]);
    expect(a.results[2]!.losses).toHaveLength(4);
    expect(a.observations).toHaveLength(36);
    for (const deadline of [3000, 6000]) {
      const arm = a.observations.filter(o => o.timeoutMs === deadline);
      expect(new Set(arm.map(o => o.caseId)).size).toBe(18);
      expect(arm.every(o => o.elapsedMs >= 0)).toBe(true);
    }
    expect(a.p95).toBeGreaterThanOrEqual(a.p50);
    const report = feasibilityReport();
    expect(report).toContain("Approval suggestions are unmeasured");
    expect(report).toContain("he-01 (coding → general)");
    expect(fetch).not.toHaveBeenCalled();
  } finally { fetch.mockRestore(); }
});
