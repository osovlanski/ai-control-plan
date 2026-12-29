import { describe, expect, it } from "vitest";
import { MAX_CLEAR_TASK_CHARS, readTaskClear, shadowTaskClear, type ClearSignalName } from "../src/task-clear.js";
import { CLEAR_TASK_ROWS } from "../src/size-tables/index.js";

const CHECKS = ["typecheck", "tests"];
const work = (goal: string, more: object = {}) => ({ goal, constraints: [] as string[], profile: "auto" as const, ...more });
const read = (goal: string, checks: readonly string[] | undefined = CHECKS, more: object = {}) => readTaskClear(work(goal, more), checks);
const failing = (goal: string, more: object = {}) => Object.entries(read(goal, CHECKS, more).signals).filter(([, s]) => !s.ok).map(([name, s]) => `${name}: ${s.rule}`);

describe("which tasks are clear (task-clear-v1)", () => {
  it.each([
    ["Fix src/add.mjs so `pnpm test` passes (add(2, 3) should be 5, it currently subtracts).", "named-file"],
    ["Fix the off-by-one error in the pagination helper", "named-part"],
    ["Remove the deprecated harnessSingleMode config key", "named-symbol"],
    ["Make GET /api/tasks/:id return 404 for an unknown id", "named-route"],
    ['Fix the crash that says "Cannot read properties of undefined"', "exact-error"],
    ["תקן את הבאג בפונקציית החיבור", "named-part"],
    ["תקן את parseDate כך שיחזיר null על מחרוזת ריקה", "named-symbol"],
    ["תקן את הבאג בפונקציית הניתוח של התאריכים והוסף בדיקה שמכסה אותו.", "named-part"],
    // A test for the change is part of it.
    ["Fix parseDate in src/date.ts and add a regression test", "named-file"],
    // One word of a sensitive area or of wide work says nothing by itself.
    ["Make parsePlan in src/plan.ts return all rows", "named-file"],
    ["Fix the label of the permission badge in src/Badge.tsx", "named-file"],
    // What a path is called does not describe the work.
    ["Rename the variable `x` to `count` in src/restore.ts", "named-file"],
  ])("clear: %s", (goal, rule) => {
    expect(failing(goal)).toEqual([]);
    expect(read(goal)).toMatchObject({ version: "task-clear-v1", clear: true, signals: { target: { ok: true, rule } } });
  });

  it("does not count a long text against a precise request for one change", () => {
    const goal = `Fix formatPercent in packages/core/src/format.ts. It rounds 12.4999 up to 13 percent, and it should round down to 12. ${"The value comes from the usage summary and has up to six digits after the point. ".repeat(12)} Change the rounding to one step only. Add a test with 12.4999 and one with 12.5.`;
    expect(goal.length).toBeGreaterThan(1_000);
    expect(failing(goal)).toEqual([]);
  });

  it.each<[string, ClearSignalName, string]>([
    ["Add a dark mode", "target", "no-named-place"],
    ["תוסיף מצב כהה", "target", "no-named-place"],
    ["Fix the new helper", "target", "no-named-place"],
    ["Write the integration with GitHub and TypeScript", "target", "no-named-place"],
    ["Rename userId in src/user.ts everywhere", "scope", "everywhere"],
    ["תחליף את userId בכל הקבצים", "scope", "everywhere"],
    ["Fix the import in a.ts, b.ts, c.ts and d.ts", "scope", "many-files"],
    ["Change src/a.ts:\n- one\n- two\n- three\n- four", "scope", "many-steps"],
    ["Fix the typo in src/a.ts and build a settings screen", "scope", "several-jobs"],
    ["תקן את src/a.ts ותוסיף מסך הגדרות", "scope", "several-jobs"],
    ["Explain what src/a.ts does", "checks", "no-change-asked"],
    ["Fix the plan in src/a.ts but do not change any files", "checks", "no-change-asked"],
    ["מה עושה src/a.ts?", "checks", "no-change-asked"],
    ["Fix the race in src/queue.ts", "thinking", "hard-work"],
    ["תקן את המרוץ ב-src/queue.ts", "thinking", "hard-work"],
    ["Write a migration that adds a classifier_version column to tasks", "thinking", "stored-data"],
    ["כתוב מיגרציה שמוסיפה עמודה classifier_version", "thinking", "stored-data"],
    ["Fix src/a.ts, not sure what is wrong", "thinking", "unknown-cause"],
    ["תקן את src/a.ts, לא ברור מה קרה", "thinking", "unknown-cause"],
    ["Update src/a.ts on the server", "environment", "outside-the-repository"],
    ["Change the api key that src/a.ts reads", "environment", "outside-the-repository"],
    ["תעדכן את src/a.ts בשרת", "environment", "outside-the-repository"],
    ["Fix src/a.ts, see https://example.com/issue", "environment", "outside-the-repository"],
    ["Make src/rows.ts delete old rows", "risk", "high-risk"],
    ["תקן את src/a.ts כך שימחק, מחק שורות ישנות", "risk", "high-risk"],
  ])("not clear: %s", (goal, signal, rule) => {
    const r = read(goal);
    expect(r.clear).toBe(false);
    expect(r.signals[signal]).toEqual({ ok: false, rule });
  });

  it("needs a project check that is known to exist", () => {
    const goal = "Fix the typo in src/a.ts";
    expect(read(goal).signals.checks).toEqual({ ok: true, rule: "project-typecheck-tests" });
    expect(readTaskClear(work(goal), undefined)).toMatchObject({ clear: false, signals: { checks: { ok: false, rule: "checks-unknown" } } });
    expect(read(goal, [])).toMatchObject({ clear: false, signals: { checks: { ok: false, rule: "no-project-check" } } });
  });

  it("reads the constraints too, unless the plane wrote them for a plan's part", () => {
    const constraints = ["Then deploy it to production"];
    expect(failing("Fix the typo in src/a.ts", { constraints })).toContain("risk: high-risk");
    expect(failing("Fix the typo in src/a.ts", { constraints, planPart: true })).toEqual([]);
  });

  it("does not read a text that is too long, and answers quickly on hostile ones", () => {
    expect(read(`Fix src/a.ts ${"x ".repeat(MAX_CLEAR_TASK_CHARS)}`)).toMatchObject({ clear: false, signals: { target: { rule: "too-long-to-read" } } });
    for (const piece of ["the a ", "a", "a_", "aB", "/a.", " ", ", ", "and ", "- ", "\n", "live a ", "all the a ", "error: \"", "ותוסיף ", "כל ה", "the the-", "GET /a"]) {
      const started = performance.now();
      read(piece.repeat(MAX_CLEAR_TASK_CHARS).slice(0, MAX_CLEAR_TASK_CHARS));
      expect(performance.now() - started, JSON.stringify(piece)).toBeLessThan(500);
    }
  });
});

describe("the clear label in a routing decision", () => {
  const input = { intent: work("Fix the typo in src/a.ts"), projectChecks: CHECKS, harness: "claude-code", offered: ["opus", "sonnet"], free: true };
  it("is a shadow that says what the clear rule would have asked for", () => {
    expect(CLEAR_TASK_ROWS).toEqual({ "claude-code": { model: "sonnet", effort: "medium" } });
    expect(shadowTaskClear(input)).toMatchObject({ clear: true, shadow: true, wouldChoose: { selector: "sonnet", effort: "medium" } });
  });
  it.each([
    ["a person picked the model, or a try fell short", { free: false }],
    ["the assistant does not offer it", { offered: ["opus"] }],
    ["the harness has no clear row", { harness: "codex" }],
    ["the harness is unknown", { harness: undefined }],
    ["the person asked for the best quality", { intent: work("Fix the typo in src/a.ts", { profile: "best-quality" }) }],
  ])("keeps the label and names no model when %s", (_why, more) => {
    const r = shadowTaskClear({ ...input, ...more });
    expect(r.clear).toBe(true);
    expect(r).not.toHaveProperty("wouldChoose");
  });
  it("names no model for a task that is not clear", () => {
    expect(shadowTaskClear({ ...input, projectChecks: undefined })).not.toHaveProperty("wouldChoose");
  });
});
