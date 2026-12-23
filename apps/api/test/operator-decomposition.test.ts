import { describe, expect, it } from "vitest";
import { PHASE_PROFILES, decomposePrompt } from "../src/modules/operator-decomposition.js";
import { mobilePlannerExample } from "../src/modules/operator-planner-example.js";
import { previewPromptPlan } from "../src/modules/operator-planner.js";

describe("offline prose decomposition", () => {
  it.each(["en", "he"] as const)("keeps related edits together and orders tests and read-only review in %s", language => {
    const input = mobilePlannerExample(language), before = structuredClone(input);
    const plan = previewPromptPlan(input);
    expect(plan).toEqual(previewPromptPlan(input));
    expect(input).toEqual(before);
    expect(plan).toMatchObject({
      recommendation: "split", decomposition: "ordered-phases",
      children: [
        { id: "code", dependsOn: [], file: input.files.code, readOnly: false,
          proposed: { target: { selector: "fake/code" }, effort: "medium" } },
        { id: "tests", dependsOn: ["code"], file: input.files.tests, readOnly: false,
          proposed: { target: { selector: "fake/tests" }, effort: "low" } },
        { id: "review", dependsOn: ["tests"], file: null, readOnly: true,
          proposed: { target: { selector: "fake/review" }, effort: "high" } },
      ],
      single: { estimate: { spend: { apiUsd: { typical: 2 } } } },
      split: { totals: { spend: { apiUsd: { typical: 1.5 } } } },
    });
    expect(plan.children[0]?.goal).toContain(language === "en" ? "fix its responsive layout" : "תקן את הפריסה");
  });

  it("accepts two phases without inventing a third", () => {
    expect(decomposePrompt("Fix the menu and review the result.").steps.map(s => s.id)).toEqual(["code", "review"]);
    expect(decomposePrompt("תקן את התפריט והוסף בדיקות").steps.map(s => s.id)).toEqual(["code", "tests"]);
  });

  it("recognizes a trailing docs phase in English and Hebrew, scored under the cost profile", () => {
    expect(decomposePrompt("Implement the export, add tests, review it and write a short release note.").steps.map(s => [s.id, s.dependsOn]))
      .toEqual([["code", []], ["tests", ["code"]], ["review", ["tests"]], ["docs", ["review"]]]);
    expect(decomposePrompt("תקן את התפריט וכתוב הערת שחרור").steps.map(s => s.id)).toEqual(["code", "docs"]);
    expect(decomposePrompt("Fix the menu and update the changelog").steps.at(-1)).toMatchObject({ id: "docs", readOnly: false });
    // Docs is last: writing the note first and editing after is not a forward sequence.
    expect(decomposePrompt("Write the release note and fix the menu").reason).toBe("ambiguous-order");
    expect(PHASE_PROFILES).toEqual({ code: "best-quality", tests: "auto", review: "auto", docs: "lowest-tokens" });
  });

  it("never extracts a partial plan from unsupported, conditional, reversed or nested work", () => {
    for (const text of [
      "Fix the menu", "Fix the menu and fix the labels", "Fix it, add tests, deploy it",
      "Review changes and fix the bug", "Add tests, write tests", "Fix it or add tests",
      "Fix it, add tests if needed", "Fix it without tests and review it", "Fix it\n- add tests",
      "תקן את התפריט ואל תוסיף בדיקות", "תקן ואז הוסף בדיקות", "שפר את המסך, הוסף בדיקות אם צריך",
      "Fix " + "a".repeat(4096) + " and add tests",
    ]) expect(decomposePrompt(text).steps, text).toEqual([]);
  });

  it("respects the workspace child limit", () => {
    const input = mobilePlannerExample();
    expect(previewPromptPlan({ ...input, maxChildren: 2 })).toMatchObject({
      decomposition: "child-cap", recommendation: "single", children: [],
    });
    expect(() => decomposePrompt(input.prompt, 101)).toThrow(/cap/);
  });

  it("shows unpriced candidates without guessing paths and rejects conflicting or noncanonical writes", () => {
    const input = mobilePlannerExample();
    const preview = previewPromptPlan({ ...input, files: {} });
    expect(preview).toMatchObject({ reason: "unknown-writes", split: null, recommendation: "single" });
    expect(preview.children.map(c => c.file)).toEqual([null, null, null]);
    for (const tests of ["SRC/shell.tsx", "src", "../foo", "./test.ts"]) {
      expect(() => previewPromptPlan({ ...input, files: { ...input.files, tests } })).toThrow(/writes|path/);
    }
  });

  it("reuses cost and eligibility gates for every phase", () => {
    const input = mobilePlannerExample();
    expect(previewPromptPlan({ ...input, tasks: [] }).recommendation).toBe("single");
    expect(previewPromptPlan({ ...input, observations: input.observations.slice(0, -1) })).toMatchObject({
      recommendation: "single", reason: "missing-route", split: null,
    });
    expect(previewPromptPlan({ ...input, observations: [] }).recommendation).toBe("none");
  });
});
