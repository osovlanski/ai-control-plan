import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { assess, decide, devCases, predictions, selectThreshold } from "../src/provider-lab/intake-abstention.js";
import { checkSplit, cohorts } from "../src/provider-lab/intake-feasibility.js";
import { fitKinds } from "../src/provider-lab/intake-linear.js";
import { training } from "../src/provider-lab/intake-training.js";
import { validateIntake, validationCases } from "../src/provider-lab/intake-validation.js";

it("keeps threshold development disjoint from training and both earlier sets", () => {
  expect(devCases).toHaveLength(48);
  expect(createHash("sha256").update(JSON.stringify(devCases)).digest("hex"))
    .toBe("9d013184ec8460de0752f3349439f91412d0476dec897ac9b7681932cc670e33");
  checkSplit([...Object.values(training).flat(), ...cohorts.flatMap(c => c.items.map(i => i.goal)),
    ...validationCases().map(r => r.goal)], devCases.map(r => r.goal));
});

it("keeps rules on ties, unknown features, low margins and ineligible goals", () => {
  expect(fitKinds(training).score("東京")).toEqual({ kind: "general", margin: 0 });
  const row = { id: "x", expected: "review", eligible: true, kind: "coding", rules: "general", margin: 1.5 } as const;
  expect(decide(row, 1.5)).toBe("coding");
  expect(decide(row, 1.501)).toBe("general");
  expect(decide({ ...row, margin: 0 }, 0)).toBe("general");
  expect(decide({ ...row, eligible: false }, 0)).toBe("general");
  expect(decide(row, Infinity)).toBe("general");
});

it("selects on development only and keeps the rules-only option", () => {
  const { selected, sweep } = selectThreshold();
  expect(sweep).toHaveLength(22);
  expect(sweep.at(-1)).toMatchObject({ overrides: 0, correct: 12 });
  expect(selected).toMatchObject({ minimum: 1.5, correct: 23, overrides: 11, losses: [] });
  expect(sweep.every(s => s.losses.length || s.correct <= selected.correct)).toBe(true);
});

it("reproduces #543 and reports the correction cost of avoiding all five regressions", () => {
  const rows = predictions(validationCases());
  expect(rows.map(r => decide(r, 0))).toEqual(validateIntake().map(r => r.fallback));
  const before = assess(rows, 0);
  const after = assess(rows, selectThreshold().selected.minimum);
  expect(before).toMatchObject({ total: 100, baseline: 35, correct: 64, eligible: 64, overrides: 46 });
  expect(before.losses).toHaveLength(5);
  expect(after).toMatchObject({ correct: 38, overrides: 3, withheld: 43, losses: [] });
  expect(before.gains.length - after.gains.length).toBe(31);
});
