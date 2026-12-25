import { describe, expect, it } from "vitest";
import { decideTaskSize, MAX_SMALL_TASK_CHARS, readTaskSize } from "../src/task-size.js";

const read = (goal: string, more: Partial<Parameters<typeof readTaskSize>[0]> = {}) =>
  readTaskSize({ goal, constraints: [], profile: "auto", ...more });

describe("which tasks are small and low-risk (task-size-v1)", () => {
  it.each([
    ["Fix the typo in the header", "mechanical-edit"],
    ["Rename getUser to fetchUser in the profile card", "mechanical-edit"],
    ["Remove unused imports", "mechanical-edit"],
    ["Update the README with the new start command", "text-only"],
    ["write a short release note", "text-only"],
    ["Implement a small formatPercent helper in the core package", "says-small"],
    ["What is 1+1?", "plain-question"],
    ["Explain how the theme picker works", "plain-question"],
    ["Handle an empty list in src/format.ts", "one-named-file"],
    ["תקן את שגיאת הכתיב בכותרת, שגיאת כתיב", "mechanical-edit"],
    ["תשנה את הכותרת של הדף", "mechanical-edit"],
    ["כתוב הערת שחרור קצרה", "text-only"],
    ["תוסיף פונקציה קטנה שמעגלת אחוזים", "says-small"],
    ["מה ההבדל בין שני הנושאים?", "plain-question"],
  ])("small: %s", (goal, rule) => expect(read(goal)).toEqual({ small: true, rule }));

  it.each([
    ["Fix the typo in the deploy script", "high-risk"],
    ["Make a small change that deletes old rows", "high-risk"],
    ["Fix a small bug in the login form", "sensitive-area"],
    ["Rename a column in the schema", "sensitive-area"],
    ["תיקון קטן בהרשאות", "sensitive-area"],
    ["שינוי קטן בפריסה", "sensitive-area"],
    ["Rename the helper everywhere", "wide-or-hard"],
    ["Fix the race in src/queue.ts", "wide-or-hard"],
    ["Why does the page load slowly?", "wide-or-hard"],
    ["This is not a small change", "wide-or-hard"],
    ["What should we build next?", "wide-or-hard"],
    ["למה הדף נטען לאט?", "wide-or-hard"],
    ["תחקור את הבעיה בצ'אט", "wide-or-hard"],
    ["Implement a small helper, add regression tests", "several-jobs"],
    ["Fix the typo and build a settings screen", "several-jobs"],
    ["תקן שגיאת כתיב ותוסיף מסך", "several-jobs"],
    ["Can you build a dashboard?", "not-shown-small"],
    ["Add a dark mode", "not-shown-small"],
    ["תבנה מסך הגדרות", "not-shown-small"],
    ["Copy src/a.ts to src/b.ts", "not-shown-small"],
    ["", "not-shown-small"],
  ])("default model: %s", (goal, rule) => expect(read(goal)).toEqual({ small: false, rule }));

  it("keeps the default for a best-quality task and for a long request, whatever they say", () => {
    expect(read("Fix the typo", { profile: "best-quality" })).toEqual({ small: false, rule: "quality-profile" });
    expect(read(`Fix the typo ${"x".repeat(MAX_SMALL_TASK_CHARS)}`)).toEqual({ small: false, rule: "long-request" });
  });

  it("reads risk in the constraints always, and width in them unless the plane wrote them", () => {
    const quoted = ['This is part 3 of 3 of a larger request: "Refactor the parser, add tests, write a release note". Do only this part.'];
    expect(read("write a release note", { constraints: quoted }).small).toBe(false);
    expect(read("write a release note", { constraints: quoted, planPart: true })).toEqual({ small: true, rule: "text-only" });
    expect(read("write a release note", { constraints: ["Then deploy it"], planPart: true }).small).toBe(false);
  });

  it("answers quickly on hostile text at the limit", () => {
    const started = performance.now();
    for (const piece of ["fix ", "small a ", "a.", ", and ", "ותוסיף ", "write "]) read(piece.repeat(400).slice(0, MAX_SMALL_TASK_CHARS));
    expect(performance.now() - started).toBeLessThan(200);
  });
});

describe("the rule on one assistant", () => {
  const intent = { goal: "Fix the typo in the header", constraints: [], profile: "auto" as const };
  const offered = ["opus", "sonnet", "haiku"];
  it("names the small-task model only where the harness has one and the assistant offers it", () => {
    expect(decideTaskSize({ intent, harness: "claude-code", offered })).toEqual({ version: "task-size-v1", small: true, rule: "mechanical-edit", selector: "sonnet" });
    expect(decideTaskSize({ intent, harness: "claude-code", offered: ["opus"] })).toBeUndefined();
    expect(decideTaskSize({ intent, harness: "codex", offered })).toBeUndefined();
    expect(decideTaskSize({ intent, harness: "constructor", offered })).toBeUndefined();
    expect(decideTaskSize({ intent, harness: undefined, offered })).toBeUndefined();
  });
  it("goes back to the default once the work showed it was not small", () => {
    expect(decideTaskSize({ intent, harness: "claude-code", offered, history: "checks-failed" })).toEqual({ version: "task-size-v1", small: false, rule: "checks-failed" });
  });
});
