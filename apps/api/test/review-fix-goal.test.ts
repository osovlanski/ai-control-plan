import { expect, it } from "vitest";
import { fixGoal } from "../src/modules/reviews.js";

it("carries a bounded goal, blocking findings first", () => {
  const f = (id: string, severity: string) => ({ id, severity, file: "feature.txt", line: 1, evidence: "reasoned", claim: "x".repeat(1990), failureScenario: "y".repeat(1990) });
  const text = fixGoal("t1", { round: 1, reviewed_sha: "a".repeat(40), criteria_json: "[]", report_json: JSON.stringify({ criteria: [], findings: [...Array.from({ length: 40 }, (_, i) => f(`M${i}`, "major")), f("B1", "blocking")] }) }, "do it", "failed");
  expect(text.length).toBeLessThan(63_000);
  expect(text.indexOf("[blocking] B1")).toBeLessThan(text.indexOf("[major] M0"));
  expect(text).toMatch(/\(\d+ more not shown\)/);
  expect(text).toContain("own checks failed at that commit");
});
