import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { holdout } from "../src/provider-lab/intake-holdout.js";
import { training } from "../src/provider-lab/intake-training.js";
import { summary, validateIntake, validationCases, validationReport } from "../src/provider-lab/intake-validation.js";

it("pins the training and fresh labeled data and checks all twelve language/kind cells", () => {
  const digest = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
  expect(digest(training)).toBe("315d1d51497b8f717a1e4c57e70811bd6932773f47bb2210574dfd1fa2c489eb");
  expect(digest(holdout)).toBe("90d0f7ef9b0ad1417e285c9bd9016f9e89f196acbd87cc09587e7817e94522c1");
  const rows = validationCases();
  expect(new Set(rows.map(r => r.id)).size).toBe(100);
  for (const expected of ["coding", "review", "research", "general"]) {
    const subset = rows.filter(r => r.expected === expected);
    expect(["he", "mixed", "en"].map(language => subset.filter(r => r.language === language).length))
      .toEqual([10, 8, 7]);
  }
});

it("counts corrections and regressions independently and preserves every ineligible decision", () => {
  const rows = validateIntake();
  expect(summary(rows)).toEqual({ total: 100, eligible: 64, rules: 35, linear: 63, fallback: 64, gains: 34, losses: 5 });
  expect(summary(rows.filter(r => r.eligible))).toMatchObject({ total: 64, rules: 16, fallback: 45 });
  for (const row of rows) {
    expect(row.eligible).toBe(row.language !== "en" && row.rules === "general");
    expect(row.fallback).toBe(row.eligible ? row.linear : row.rules);
  }
  expect(rows.filter(r => r.rules === r.expected && r.fallback !== r.expected).map(r => r.id))
    .toEqual(["he-general-1", "he-general-2", "he-general-6", "he-general-10", "mixed-general-7"]);
});

it("reproduces the report offline, shows all misses and omits prompt text", () => {
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected provider request"));
  try {
    const report = validationReport();
    expect(report).toEqual(validationReport());
    expect(report).toContain("| mixed | 32 | 24 | 9 | 24 | 23 | 15 | 1 |");
    expect(report.match(/^\| (?:he|mixed|en)-/gm)).toHaveLength(36);
    for (const row of validationCases()) expect(report).not.toContain(row.goal);
    expect(fetch).not.toHaveBeenCalled();
  } finally { fetch.mockRestore(); }
});
