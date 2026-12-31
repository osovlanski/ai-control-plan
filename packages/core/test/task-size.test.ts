import { describe, expect, it } from "vitest";
import { decideTaskSize, MAX_SMALL_TASK_CHARS, readTaskSize, sizeOf, sizeOfReview, sizeRow } from "../src/task-size.js";

const read = (goal: string, more: Partial<Parameters<typeof readTaskSize>[0]> = {}) =>
  readTaskSize({ goal, constraints: [], profile: "auto", ...more });

describe("which tasks are small and low-risk (task-size-v4)", () => {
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
    ["שינוי קטן בפריסה", "high-risk"], ["שינוי קטן בתשלום", "sensitive-area"],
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
    expect(decideTaskSize({ intent, harness: "claude-code", offered })).toEqual({ version: "task-size-v4", size: "small", small: true, rule: "mechanical-edit", selector: "sonnet" });
    expect(decideTaskSize({ intent, harness: "claude-code", offered: ["opus"] })).toBeUndefined();
    expect(decideTaskSize({ intent, harness: "codex", offered })).toBeUndefined();
    expect(decideTaskSize({ intent, harness: "constructor", offered })).toBeUndefined();
    expect(decideTaskSize({ intent, harness: undefined, offered })).toBeUndefined();
  });
  it("goes back to the default once the work showed it was not small", () => {
    expect(decideTaskSize({ intent, harness: "claude-code", offered, history: "checks-failed" })).toEqual({ version: "task-size-v4", size: "normal", small: false, rule: "checks-failed" });
  });
  it("keeps in its answer that earlier checks could not run, without moving the size", () => {
    expect(decideTaskSize({ intent, harness: "claude-code", offered, notCounted: "checks-could-not-run" })).toMatchObject({ size: "small", selector: "sonnet", notCounted: "checks-could-not-run" });
  });
  it("uses the operator's own rows over the table, and only for a model the assistant offers", () => {
    const own = { small: { model: "haiku" }, hard: { model: "fable" } };
    expect(decideTaskSize({ intent, harness: "claude-code", offered, own })).toMatchObject({ selector: "haiku" });
    const hard = { ...intent, goal: "Investigate why the page loads slowly" };
    expect(decideTaskSize({ intent: hard, harness: "claude-code", offered, own })).not.toHaveProperty("selector");
    expect(decideTaskSize({ intent: hard, harness: "claude-code", offered: [...offered, "fable"], own })).toMatchObject({ size: "hard", small: false, selector: "fable" });
    expect(sizeRow("claude-code", "small", own)).toEqual({ model: "haiku", effort: "medium" });
    expect(sizeRow("cursor", "hard", own)).toEqual({ effort: "high" });
  });
  it("gives a Codex level only together with the model it belongs to", () => {
    const codex = { harness: "codex", offered: ["default", "gpt-6-luna", "gpt-6.2-sol", "gpt-6.3-astra"], level: "medium" as const };
    const hard = { ...intent, goal: "Investigate why the page loads slowly" };
    expect(decideTaskSize({ intent, ...codex })).toMatchObject({ size: "small", selector: "gpt-6-luna", effort: "high" });
    expect(decideTaskSize({ intent: hard, ...codex, level: "high" })).toMatchObject({ size: "hard", selector: "gpt-6.2-sol", effort: "high" });
    // Sol is not offered: the default runs normal and hard work, at its own level.
    for (const [goal, size] of [["Refactor the parser module", "normal"], [hard.goal, "hard"]] as const) {
      const other = decideTaskSize({ intent: { ...intent, goal }, ...codex, offered: ["default", "gpt-6-luna", "gpt-6.3-astra"] });
      expect(other).toMatchObject({ size });
      expect(other).not.toHaveProperty("selector");
      expect(other).not.toHaveProperty("effort");
    }
    // An adapter that takes no level with the model still gets the model.
    expect(decideTaskSize({ intent, harness: "codex", offered: codex.offered })).not.toHaveProperty("effort");
    // Another profile, and a request for speed, say the level themselves. An operator's row comes before the table.
    expect(decideTaskSize({ intent: { ...hard, profile: "best-quality" }, ...codex, level: "high" })).toMatchObject({ effort: "high" });
    expect(decideTaskSize({ intent, ...codex, level: "low" })).toMatchObject({ effort: "low" });
    expect(decideTaskSize({ intent, ...codex, own: { small: { effort: "medium" } } })).toMatchObject({ selector: "gpt-6-luna", effort: "medium" });
  });
});

describe("the size of a task", () => {
  const size = (goal: string, history?: Parameters<typeof sizeOf>[1], more: object = {}) => sizeOf({ goal, constraints: [], profile: "auto", ...more }, history).size;
  it.each([
    ["Fix the typo in the header", "small"], ["Implement a small formatPercent helper", "small"], ["What is 1+1?", "small"],
    ["Refactor the parser module", "normal"], ["Add a dark mode", "normal"], ["תקן את הבאג בכפתור השליחה", "normal"], ["", "normal"],
    ["Fix the failing test", "normal"], ["Review the parser", "normal"],
    ["Investigate why the page loads slowly", "hard"], ["Design the backup architecture", "hard"], ["Debug the race in the scheduler", "hard"],
    ["Rename the field everywhere in the API", "hard"], ["Delete the production database backups", "normal"],
    ["Drop the staging analytics table", "normal"], ["Fix the typo in the deploy script", "normal"], ["Investigate the failed production deploy", "hard"],
    ["תמחק את גיבויי הייצור", "normal"], ["תחקור למה הפריסה לייצור נכשלה", "hard"],
    ["למה הדף נטען לאט?", "hard"], ["תחקור את הבעיה בצ'אט", "hard"], ["תכנן ארכיטקטורה לגיבוי", "hard"],
  ])("%s: %s", (goal, expected) => expect(size(goal)).toBe(expected));

  it("moves up one size when the work was tried and fell short, and stops at hard", () => {
    for (const history of ["checks-failed", "context-full", "review-asked"] as const) {
      expect(sizeOf({ goal: "Fix the typo", constraints: [], profile: "auto" }, history)).toEqual({ size: "normal", rule: history });
      expect(sizeOf({ goal: "Add a dark mode", constraints: [], profile: "auto" }, history)).toEqual({ size: "hard", rule: history });
      expect(size("Investigate the crash", history)).toBe("hard");
    }
  });
  it("keeps risk out of a mission's size, and gives a review of high-risk work the hard row", () => {
    const work = (goal: string, more: object = {}) => ({ goal, constraints: [], profile: "auto" as const, ...more });
    for (const goal of ["Drop the staging analytics table", "Deploy the api", "npm publish the core package", "Fix the typo in the deploy script", "תמחק את טבלת הסטטיסטיקה", "פרוס את הגרסה לפרודקשן", "תיקון קטן בסביבת הייצור", "תחליף את הסודות הישנים"]) {
      expect(sizeOf(work(goal)), goal).toEqual({ size: "normal", rule: "high-risk" });
      expect(sizeOfReview(work(goal)), goal).toEqual({ size: "hard", rule: "high-risk" });
    }
    // Hard work stays hard, for the reason that it is hard.
    expect(sizeOf(work("Investigate the failed production deploy"))).toEqual({ size: "hard", rule: "hard-work" });
    expect(sizeOf(work("תחקור למה הפריסה נכשלה"))).toEqual({ size: "hard", rule: "hard-work" });
    for (const goal of ["תוסיף מסך הגדרות", "תפרוס את הרשימה בשתי עמודות", "תעשה פריסה דו-טורית"]) expect(sizeOf(work(goal)).size, goal).toBe("normal");
    expect(sizeOfReview(work("תוסיף מסך הגדרות"))).toEqual({ size: "normal", rule: "review" });
    expect(sizeOfReview(work("Debug the race in the scheduler"))).toEqual({ size: "hard", rule: "hard-work" });
    // Risk is found also where another rule answered first: a long request, best quality, a constraint.
    expect(sizeOfReview(work(`Deploy the api. ${"Keep the page as it is. ".repeat(30)}`))).toEqual({ size: "hard", rule: "high-risk" });
    expect(sizeOfReview(work("Deploy the api", { profile: "best-quality" }))).toEqual({ size: "hard", rule: "high-risk" });
    expect(sizeOfReview(work("Add a dark mode", { constraints: ["Then deploy it"] }))).toEqual({ size: "hard", rule: "high-risk" });
    expect(sizeOfReview(work("Add a dark mode"))).toEqual({ size: "normal", rule: "review" });
    // A failed try still moves risky work up.
    expect(sizeOf(work("Drop the staging analytics table"), "checks-failed")).toEqual({ size: "hard", rule: "checks-failed" });
  });
  it("reads a plan's part by its goal alone, so it starts at the size its plan showed", () => {
    const constraints = ['This is part 2 of 2 of a larger request: "Investigate the race, add tests". Do only this part.'];
    expect(size("add tests for the parser", undefined, { constraints })).toBe("hard");
    expect(size("add tests for the parser", undefined, { constraints, planPart: true })).toBe("normal");
  });
  it("answers quickly on a long hostile request", () => {
    const started = performance.now();
    for (const piece of ["design ", "race ", "memory ", "בכל ", "מחק", "סביבת ", "a".repeat(50) + " "]) size(piece.repeat(20_000));
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe("the size by meaning, when a judge answered", () => {
  const easy = { level: "trivial", highStakes: false } as const;
  const at = (goal: string, judged: object, more: object = {}) => sizeOf({ goal, constraints: [], profile: "auto", judged: judged as never, ...more });

  it("reads no word of the request", () => {
    const question = "Explain in one short sentence why 2 + 3 = 5. Do not use tools, inspect files, or modify anything.";
    expect(sizeOf({ goal: question, constraints: [], profile: "auto" }).size).toBe("normal");
    expect(at(question, easy)).toEqual({ size: "small", rule: "judged" });
    expect(at("What does the word performance mean?", easy)).toEqual({ size: "small", rule: "judged" });
    const race = "How can two workers claim the same job even though each takes a lock first?";
    expect(sizeOf({ goal: race, constraints: [], profile: "auto" }).size).toBe("small");
    expect(at(race, { level: "large" })).toEqual({ size: "hard", rule: "judged" });
  });

  it.each([["small", "normal"], ["moderate", "normal"], ["large", "hard"], ["architectural", "hard"]])("%s is %s", (level, size) =>
    expect(at("Add a filter", { level, highStakes: false })).toEqual({ size, rule: "judged" }));

  it("holds a small task at normal unless the judge said that a mistake is easy to undo", () => {
    expect(at("Fix it", { level: "trivial", highStakes: true })).toEqual({ size: "normal", rule: "judged-high-stakes" });
    expect(at("Fix it", { level: "trivial" })).toEqual({ size: "normal", rule: "judged-high-stakes" });
    expect(at("Fix it", easy, { profile: "best-quality" })).toEqual({ size: "normal", rule: "quality-profile" });
  });

  it("takes the larger size when the judge saw only part of the request", () => {
    expect(at("yes, do it", { ...easy, partial: true })).toEqual({ size: "normal", rule: "not-shown-small" });
    expect(at("Fix the typo in the header", { ...easy, partial: true }).size).toBe("small");
    expect(at("Fix the typo in the header", { level: "large", partial: true }).size).toBe("hard");
  });

  it("still moves up one size on what the work showed, and leaves an approved plan's part alone", () => {
    expect(sizeOf({ goal: "Fix it", constraints: [], profile: "auto", judged: easy }, "checks-failed")).toEqual({ size: "normal", rule: "checks-failed" });
    expect(sizeOf({ goal: "Fix it", constraints: [], profile: "auto", judged: { level: "moderate" } }, "checks-failed")).toEqual({ size: "hard", rule: "checks-failed" });
    expect(at("Fix the typo in the header", { level: "large" }, { planPart: true }).size).toBe("small");
    expect(sizeOfReview({ goal: "Fix it", constraints: [], profile: "auto", judged: easy })).toEqual({ size: "normal", rule: "review" });
  });
});
