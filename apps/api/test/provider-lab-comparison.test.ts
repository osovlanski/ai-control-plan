import { expect, it, vi } from "vitest";
import { TASK_KINDS } from "@agent-plane/core";
import { compareTraining, comparisonReport, comparisonSets } from "../src/provider-lab/intake-comparison.js";
import { expandedTraining } from "../src/provider-lab/intake-expansion.js";
import { training } from "../src/provider-lab/intake-training.js";

it("preserves all 64 original goals and checks both independently labeled suites", () => {
  const { original, pairs, evaluation, regression } = comparisonSets();
  expect(regression).toHaveLength(100);
  expect(new Set(evaluation.map(c => c.id)).size).toBe(64);
  for (const kind of TASK_KINDS) {
    expect(expandedTraining[kind]).toHaveLength(76);
    expect(expandedTraining[kind].slice(0, 16)).toEqual(training[kind]);
    for (const suite of [original, pairs]) expect(suite.filter(c => c.expected === kind)).toHaveLength(8);
  }
});

it("compares fixed and development-selected margins without changing the original baseline", () => {
  const [old, expanded] = compareTraining();
  expect(old!.selected.minimum).toBe(1.5);
  expect(expanded!.digest).toBe("6b6a70747ee14518d7d5406f38ce88c2d292f3e8529d157cc03f81203931810b");
  expect(expanded!.selected).toMatchObject({ minimum: 1.6, losses: [], correct: 39 });
  const scores = (model: NonNullable<typeof old>, name: string) => model.groups.find(g => g.name === name)!.scores;
  expect(scores(old!, "regression").map(s => s.correct)).toEqual([64, 38]);
  expect(scores(old!, "evaluation").map(s => s.correct)).toEqual([40, 22]);
  expect(scores(expanded!, "regression").map(s => s.correct)).toEqual([76, 63, 61]);
  expect(scores(expanded!, "evaluation")).toMatchObject([
    { minimum: 0, correct: 54, losses: ["hh-15", "pr-01", "pr-09", "pr-23"] },
    { minimum: 1.5, correct: 42, losses: [] },
    { minimum: 1.6, correct: 40, overrides: 24, losses: [], withheld: 25 },
  ]);
  for (const model of [old!, expanded!]) {
    for (const s of scores(model, "evaluation")) {
      const parts = ["original", "pairs"].map(n => scores(model, n).find(p => p.minimum === s.minimum)!);
      expect(s.correct).toBe(parts[0]!.correct + parts[1]!.correct);
      expect(s.eligible).toBe(64);
      expect(s.correct).toBe(s.baseline + s.gains.length - s.losses.length);
    }
  }
});

it("reports reproducible counts and case IDs offline without raw goals", () => {
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network"));
  try {
    const report = comparisonReport();
    expect(report).toEqual(comparisonReport());
    expect(report).toContain("mixed-general-2");
    for (const { goal } of comparisonSets().evaluation) expect(report).not.toContain(goal);
    expect(fetch).not.toHaveBeenCalled();
  } finally { fetch.mockRestore(); }
});
