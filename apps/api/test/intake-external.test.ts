import { expect, it } from "vitest";
import { fitLocalModel } from "../src/modules/local-task-shadow.js";
import { frozenModel, scoreExternal } from "../src/provider-lab/intake-external.js";

const one = { id: "a", goal: "תקן את המונה כך שיכלול גם את השורה האחרונה.", kind: "coding", approval: false, lang: "he", cluster: "one" };

it("matches the pinned model on synthetic text", () => {
  const frozen = frozenModel();
  const pinned = fitLocalModel();
  expect(frozen.grams).toBe(pinned.grams);
  for (const goal of [one.goal, "בדוק את התיקון", "unknown", "חקור את שגיאת API"]) {
    const { margin, ...rest } = pinned.score(goal);
    // The stored model was trained on x86; training again on ARM (the box) differs in the last digits.
    expect(frozen.score(goal)).toEqual({ ...rest, margin: expect.closeTo(margin, 9) });
  }
});

it("counts cases in estimates and unanimous clusters in exact endpoints", () => {
  const data = [one, { ...one, id: "b", kind: "review", approval: true },
    { ...one, id: "c", lang: "en", goal: "Review this synthetic diff", kind: "review", cluster: "two" }];
  const result = scoreExternal(data.map(r => JSON.stringify(r)).join("\n"));
  expect(JSON.stringify(result)).not.toContain(one.goal);
  expect(result.margin).toBe(1.6);
  expect(result.overall.approvalCount).toBe(1);
  const { rules, local } = result.overall;
  expect(local.accuracy.value).toBe(2 / 3);
  expect(local.accuracy.cluster95.lower).toBeCloseTo(1 - Math.sqrt(0.95), 10);
  expect(local.macroF1).toBeCloseTo(1 / 3);
  expect(local.confusion.find(c => c.actual === "review")?.predicted.coding).toBe(1);
  expect(local.suggestionPrecision).toMatchObject({ value: 0.5, cluster95: { total: 1, passed: 0, upper: 0.95 } });
  expect(result.byLang.he?.local.coverage.cluster95.lower).toBeCloseTo(0.05);
  expect(result.byLang.en?.local.coverage.value).toBe(0);
  expect(rules.suggestionPrecision).toMatchObject({ value: null, cluster95: { total: 0, lower: null, upper: null } });
});

it("rejects bad cases without quoting input", () => {
  const line = JSON.stringify(one);
  for (const bad of [line, one.goal, JSON.stringify({ ...one, id: "b", approval: 1 })]) {
    expect(() => scoreExternal(line + "\n" + bad)).toThrow(/^Invalid case on line 2$/);
  }
});
