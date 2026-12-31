import { describe, expect, it } from "vitest";
import { MAX_CLEAR_TASK_CHARS, readTaskClear, shadowTaskClear, type ClearSignalName, type EarlierMission } from "../src/index.js";
import { CLEAR_TASK_ROWS } from "../src/size-tables/index.js";

const CHECKS = ["typecheck", "tests"];
const work = (goal: string, more: object = {}) => ({ goal, constraints: [] as string[], profile: "auto" as const, ...more });
const read = (goal: string, kinds: readonly string[] = CHECKS, more: object = {}) => readTaskClear(work(goal, more), { kinds });
const failing = (goal: string, more: object = {}) => Object.entries(read(goal, CHECKS, more).signals).filter(([, s]) => !s.ok).map(([name, s]) => `${name}: ${s.rule}`);

describe("which tasks are clear (task-clear-v1)", () => {
  it.each([
    ["Fix src/add.mjs so `pnpm test` passes (add(2, 3) should be 5, it currently subtracts).", "named-file"],
    ["Fix the off-by-one error in the pagination helper", "named-part"],
    ["Remove the deprecated harnessSingleMode config key", "named-symbol"],
    ["Make GET /api/tasks/:id return 404 for an unknown id", "named-route"],
    ['Fix the crash that says "Cannot read properties of undefined"', "exact-error"],
    ["תקן את הבאג בפונקציית החיבור: היא מחזירה הפרש במקום סכום", "named-part"],
    ["תקן את parseDate כך שיחזיר null על מחרוזת ריקה", "named-symbol"],
    ["תקן את הבאג בפונקציית הניתוח של התאריכים כשהיום חסר והוסף בדיקה שמכסה אותו.", "named-part"],
    // A test for the change is part of it.
    ["Fix the rounding in parseDate in src/date.ts and add a regression test", "named-file"],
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
    ["Fix the import in a.ts, b.ts, c.ts and d.ts", "scope", "many-places"],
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
    // Risk is the exception: it reads what the plane wrote as well, as the size does.
    expect(failing("Fix the typo in src/a.ts", { constraints: ["Do it on the server"], planPart: true })).toEqual([]);
    expect(failing("Fix the typo in src/a.ts", { constraints: ["Do it on the server"] })).toContain("environment: outside-the-repository");
  });

  // Found by the review of #702.
  it.each<[string, ClearSignalName, string]>([
    ["Fix the failing auth test quickly", "target", "no-named-place"],
    ["Refactor the auth module to use JWT", "thinking", "sensitive-mechanism"],
    ["Refactor את מודול ה-auth כך שיעבוד עם JWT", "thinking", "sensitive-mechanism"],
    ["Improve the login component", "scope", "open-ended"],
    ["תשפר את פונקציית ההתחברות", "scope", "open-ended"],
    ["Fix ../other/src/date.ts", "environment", "path-outside-the-repository"],
    ["Fix src/../../other/date.ts", "environment", "path-outside-the-repository"],
    ["תקן את /tmp/options.json", "environment", "path-outside-the-repository"],
    ["Fix ~/notes/a.ts", "environment", "path-outside-the-repository"],
    ["Fix C:\\other\\date.ts", "environment", "path-outside-the-repository"],
    ["Fix file:///srv/a.ts", "environment", "path-outside-the-repository"],
    ["Fix the thing, but leave src/old.ts alone", "target", "no-named-place"],
    ["תתקן את זה אבל אל תיגע ב-src/old.ts", "target", "no-named-place"],
    ["Update parseDate, readUser, saveUser, formatTime", "scope", "many-places"],
    ["Fix parseDate. Build a dashboard.", "scope", "several-jobs"],
    ["Fix parseDate. After that change the menu colors.", "scope", "several-jobs"],
    ["Fix parseDate.\n- Change the menu colors", "scope", "several-jobs"],
    ["תקן את parseDate. תבנה מסך הגדרות.", "scope", "several-jobs"],
    ["תקן את src/a.ts ולאחר מכן עדכן את התפריט", "scope", "several-jobs"],
    ["Fix the typo in src/a.ts. Do not run tests, lint or typecheck.", "checks", "check-forbidden"],
    ["Fix the typo in src/a.ts. Skip all checks.", "checks", "check-forbidden"],
    ["Fix the typo in src/a.ts. Do not run any verification.", "checks", "check-forbidden"],
    ["Fix the typo in src/a.ts, without running checks.", "checks", "check-forbidden"],
    ["Fix the typo in src/a.ts. Tests and typecheck must not be run.", "checks", "check-forbidden"],
    ["תקן שגיאת כתיב ב-src/a.ts. אל תריץ בדיקות.", "checks", "check-forbidden"],
    ["תקן שגיאת כתיב ב-src/a.ts, אל תריץ typecheck או tests", "checks", "check-forbidden"],
    ["תקן שגיאת כתיב ב/tmp/options.json", "environment", "path-outside-the-repository"],
    ["תקן שגיאת כתיב ב־/data/options.json", "environment", "path-outside-the-repository"],
    ["Update the pagination helper, the sorting helper, the parsing helper and the export helper", "scope", "many-places"],
    ["Update the pagination helper, sorting helper, parsing helper and export helper", "scope", "many-places"],
    ["עדכן את רכיב הדפדוף, רכיב המיון, רכיב הניתוח ורכיב הייצוא", "scope", "many-places"],
    ["Update parseDate in src/date.ts to handle empty input. Return the sorted list from the export helper.", "scope", "several-jobs"],
  ])("not clear: %s", (goal, signal, rule) => {
    expect(read(goal).signals[signal]).toEqual({ ok: false, rule });
  });

  it.each([
    "Fix the login function in src/login.ts so an empty name gives an error. Add a test for it.",
    "תקן את parseDate ב-src/date.ts כך שיחזיר null. תוסיף בדיקה למחרוזת ריקה.",
    "Update parseDate in src/date.ts to handle empty input.\nThe form sends an empty string for an optional date.\nReturn null.",
    `Update parseDate in src/date.ts to handle empty input.\n${"The form sends an empty string for an optional date.\n".repeat(25)}Return null.`,
    "Update the pagination helper. The pagination helper shows ten rows. The pagination helper should show twenty.",
    "תקן שגיאת כתיב ב/api/users",
    "Fix the typo in src/tmp/a.ts",
    "Fix src/api/users.ts: `/api/users` returns 500 when the name is empty",
  ])("stays clear: %s", (goal) => { expect(failing(goal)).toEqual([]); });

  // Round 3 of the review of #702.
  const HELPERS = "Update the pagination helper, the sorting helper, the parsing helper and the export helper";
  it.each<[string, ClearSignalName, string]>([
    ...[". See README.md.", ". Follow src/style.ts.", " as described in README.md", " like the one in src/a.ts", " to match the pattern in src/a.ts", " and mention it in src/log.ts"].map((t): [string, ClearSignalName, string] => [HELPERS + t, "scope", "many-places"]),
    ["Update parseDate, readUser, saveUser, formatTime. See src/user.ts.", "scope", "many-places"],
    ["עדכן את רכיב הדפדוף, רכיב המיון, רכיב הניתוח ורכיב הייצוא. ראה README.md", "scope", "many-places"],
    ["עדכן את parseDate, readUser, saveUser, formatTime לפי src/style.ts", "scope", "many-places"],
    ...["Do not execute any commands.", "Do not run any commands.", "Run no commands.", "Don't use the terminal.", "Never execute shell commands.", "Edit only, without running any commands.", "Commands must not be run.", "אל תריץ פקודות.", "בלי להריץ שום פקודה", "אל תריץ commands"].map((t): [string, ClearSignalName, string] => [`Fix the typo in src/a.ts. ${t}`, "checks", "check-forbidden"]),
    ...["Update the absolute file /api/config.ts on disk.", "Update /api/settings.py", "Fix the typo in the folder /api/config", "תקן שגיאת כתיב בקובץ /api/config", "תקן שגיאת כתיב ב/api/config.ts"].map((t): [string, ClearSignalName, string] => [t, "environment", "path-outside-the-repository"]),
  ])("not clear: %s", (goal, signal, rule) => {
    expect(read(goal, ["tests", "lint", "typecheck"]).signals[signal]).toEqual({ ok: false, rule });
  });
  it.each([
    "Rename the arguments of parseDate, readUser, saveUser and formatTime in src/user.ts",
    "Update src/user.ts so parseDate, readUser, saveUser and formatTime return null",
    "Fix the typo in src/a.ts. The callers are parseDate, readUser, saveUser and formatTime.",
    "שנה את parseDate, readUser, saveUser ו-formatTime ב-src/user.ts",
    "Fix the typo that GET /api/openapi.json returns",
    "Fix the typo in src/a.ts. Do not run the server script.",
    "תקן שגיאת כתיב ב-src/a.ts. אל תריץ lint.",
  ])("stays clear: %s", (goal) => { expect(failing(goal)).toEqual([]); });

  it("takes no place from a constraint", () => {
    expect(failing("Fix it", { constraints: ["Do not use src/old.ts"] })).toContain("target: no-named-place");
    expect(failing("Fix it", { constraints: ["Follow src/style.ts"] })).toContain("target: no-named-place");
  });

  it("reads risk and hard work to the end of an accepted text, and a precise long one stays clear", () => {
    const en = `Fix the rounding in parseDate in src/date.ts. ${"The value has six digits after the point. ".repeat(110)}`;
    const he = `תקן את העיגול ב-parseDate ב-src/date.ts. ${"הערך מגיע מהטופס ויש בו שש ספרות. ".repeat(130)}`;
    expect(Math.min(en.length, he.length)).toBeGreaterThan(4_096);
    expect(failing(en)).toEqual([]);
    expect(failing(he)).toEqual([]);
    expect(failing(`${en} There is a race condition.`)).toContain("thinking: hard-work");
    expect(failing(`${he} מחק שורות`)).toContain("risk: high-risk");
    expect(failing(`${he} truncate table logs`)).toContain("risk: high-risk");
    expect(failing("Fix src/a.ts", { constraints: ["truncate table logs"], planPart: true })).toContain("risk: high-risk");
  });

  it("is not clear when the request forbids the only check, or the check is not known to run", () => {
    const goal = "Fix the typo in src/a.ts. Do not run tests.";
    expect(read(goal, ["tests"]).signals.checks).toEqual({ ok: false, rule: "check-forbidden" });
    expect(read("תקן את src/a.ts בלי להריץ בדיקות", ["tests"]).signals.checks).toEqual({ ok: false, rule: "check-forbidden" });
    expect(read("Fix the typo in src/a.ts. Do not run pnpm test.", ["tests"]).signals.checks).toEqual({ ok: false, rule: "check-forbidden" });
    expect(read("Fix the typo in src/a.ts. Do not run lint or tests.", ["tests", "lint", "typecheck"]).signals.checks).toEqual({ ok: true, rule: "project-typecheck" });
    expect(read(goal, ["tests", "lint"]).signals.checks).toEqual({ ok: true, rule: "project-lint" });
    for (const held of ["checks-blocked-last-time", "checks-not-proven-to-run"] as const) {
      expect(readTaskClear(work("Fix the typo in src/a.ts"), { kinds: CHECKS, held })).toMatchObject({ clear: false, signals: { checks: { ok: false, rule: held } } });
    }
  });

  describe("a bug that the request does not describe (itay, 2026-12-29)", () => {
    const HE = "תקן את הבאג בפונקציית החיבור", EN = "Fix the bug in parseDate";
    const after = (goal: string, missions: EarlierMission[], whole = true) => readTaskClear(work(goal), { kinds: CHECKS }, { missions, whole });
    const said = (text: string, asked = "Check the form"): EarlierMission => ({ asked, said: text, completed: true });
    const YESTERDAY = "parseDate returns yesterday instead of today.";

    it.each([HE, EN, "תקן את הבאג בפונקציית הניתוח של התאריכים והוסף בדיקה שמכסה אותו.", "Fix the bug in parseDate so it works", "Fix src/a.ts", "Fix the pagination helper", "תקן את parseDate"])("is not clear alone: %s", (goal) => {
      expect(read(goal)).toMatchObject({ clear: false, signals: { thinking: { ok: false, rule: "bug-not-described" } } });
    });
    it.each(["Fix the bug in parseDate: it skips the last day", "Fix the rounding bug in formatPercent", "Fix the off-by-one error in the pagination helper", "Fix the typo in src/a.ts"])("needs no conversation when the request tells it: %s", (goal) => {
      expect(failing(goal)).toEqual([]);
    });

    it.each<[string, string, EarlierMission[], string]>([
      ["it was described for the same place", EN, [said(`The menu crashes when it is empty. ${YESTERDAY}`)], "bug-described-earlier"],
      ["the same in Hebrew", HE, [said("פונקציית החיבור מחזירה הפרש במקום סכום.")], "bug-described-earlier"],
      ["the person described it and the run stopped", EN, [{ asked: "Fix parseDate: it crashes when the text is empty", said: "Stopped.", completed: false }], "bug-described-earlier"],
      ["it is the only bug spoken of", EN, [said("The form shows the wrong day because it reads UTC.")], "only-bug-in-conversation"],
      ["the only bug also says where it is", "תקן את הבאג", [said(YESTERDAY)], "only-bug-in-conversation"],
    ])("is clear when %s", (_why, goal, missions, rule) => {
      expect(after(goal, missions)).toMatchObject({ clear: true, signals: { thinking: { ok: true, rule } } });
    });

    it.each<[string, EarlierMission[], boolean?]>([
      ["there is no earlier mission", []],
      ["the conversation speaks of no bug", [said("Done. The endpoint returns ok when the plane is up.", "Add a health endpoint")]],
      ["it speaks of two and names neither place", [said("The form shows the wrong day. The menu crashes when it is empty.")]],
      ["it speaks of two in the same place", [said(`${YESTERDAY} parseDate crashes when the month is 13.`)]],
      ["it counts several", [said("I found three bugs and the menu crashes when empty.")]],
      ["the bug was already fixed", [{ asked: `Fix it: ${YESTERDAY}`, said: "Fixed.", completed: true }]],
      ["older missions are not shown, so it may not be the only one", [said("The form shows the wrong day.")], false],
    ])("is not clear when %s", (_why, missions, whole) => {
      expect(after(EN, missions, whole).signals.thinking).toEqual({ ok: false, rule: "bug-not-described" });
    });

    // Round 2 of the review of #702.
    const DATES = said("parseDate crashes on Sundays.", "Check dates"), MENU = said("The menu component skips a line.", "Check the menu");
    const fixed = (asked: string, answer = "Fixed."): EarlierMission => ({ asked, said: answer, completed: true });
    it.each<[string, string, EarlierMission[]]>([
      ["a completed fix came after the diagnosis", EN, [DATES, fixed(EN)]],
      ["the same in Hebrew", HE, [said("פונקציית החיבור קורסת כשהקלט ריק."), fixed(HE, "תוקן.")]],
      ["the fix only said \"it\"", EN, [DATES, fixed("Fix it")]],
      ["another change handled the same place", EN, [DATES, fixed("Update parseDate to handle Sundays", "Done.")]],
      ["the fix told the bug in other words", EN, [DATES, fixed("Fix parseDate: it returns the wrong month")]],
      ["the fix says it is not done, so nobody knows", EN, [DATES, fixed(EN, "Could not reproduce it.")]],
      ["a fix of another place may have been of the only known bug", EN, [DATES, fixed("Fix the bug in the menu component")]],
      ["the agent fixed it by itself", EN, [said("parseDate crashed on Sundays. I fixed it.")]],
      ["all bugs were fixed", "Fix the bug", [DATES, fixed("Fix all the bugs")]],
      ["one sentence tells two", EN, [said("parseDate crashes on Sundays and returns the wrong month on Mondays.")]],
      ["one Hebrew sentence tells two", HE, [said("פונקציית החיבור קורסת כשהקלט ריק ומחזירה הפרש במקום סכום כשהקלט תקין.")]],
      ["one mixed sentence tells two", HE, [said("פונקציית החיבור crashes on empty input ומחזירה הפרש במקום סכום.")]],
      ["the next sentence tells a second", EN, [said("parseDate crashes on Sundays. It also returns the wrong month.")]],
      ["the question told two and the answer one", EN, [said("parseDate crashes on Sundays.", "parseDate crashes on Sundays and returns the wrong month on Mondays. Check it.")]],
      ["it tells only what should happen", EN, [said("parseDate should return a date. Everything works as specified.")]],
      ["the same in Hebrew", HE, [said("פונקציית החיבור אמורה להחזיר סכום. הכל תקין.")]],
      ["it tells what might happen", EN, [said("parseDate might crash on Sundays.")]],
      ["it tells what does not happen", EN, [said("parseDate no longer crashes on Sundays.")]],
      ["it only asks", EN, [said("I did not look.", "Does parseDate crash on Sundays?")]],
      ["the place only starts with the same letters, and there is another bug", EN, [said("parseDateTime crashes on Sundays."), MENU]],
      ["somebody spoke of another bug without telling it", EN, [said("ok", "There is a bug in the footer"), MENU]],
    ])("is not clear when %s", (_why, goal, missions) => {
      expect(after(goal, missions).signals.thinking).toEqual({ ok: false, rule: "bug-not-described" });
    });
    it.each<[string, string, EarlierMission[], string]>([
      ["one of two bugs was fixed and the other is open", "Fix the bug", [DATES, MENU, fixed(EN)], "only-bug-in-conversation"],
      ["the fix was of another known bug", EN, [DATES, MENU, fixed("Fix the bug in the menu component")], "bug-described-earlier"],
      ["the bug was seen again after its fix", EN, [DATES, fixed(EN), said("parseDate still crashes on Sundays.")], "bug-described-earlier"],
      ["the fix did not finish", EN, [DATES, { ...fixed(EN, "Stopped."), completed: false }], "bug-described-earlier"],
      ["question and answer tell the same bug", EN, [said("parseDate returns yesterday instead of today because it reads UTC.", "Why does parseDate return yesterday instead of today?")], "bug-described-earlier"],
      ["the second sentence only tells how it fails", EN, [said("parseDate crashes on Sundays. It throws a TypeError.")], "bug-described-earlier"],
      ["it should do one thing and does another", EN, [said("parseDate should return today but returns yesterday.")], "bug-described-earlier"],
      ["the only open bug is in another place", HE, [said("הטופס מציג את היום במקום מחר.")], "only-bug-in-conversation"],
    ])("is clear when %s", (_why, goal, missions, rule) => {
      expect(after(goal, missions)).toMatchObject({ clear: true, signals: { thinking: { ok: true, rule } } });
    });
    it.each([" when you have time", " if you do not mind", " because the release is tomorrow", " so we can ship", " as soon as possible", " today", ", thanks", ". It is broken.", " כשתוכל", " אם יש לך זמן"])("does not take planning or politeness for a description: %s", (tail) => {
      expect(read(EN + tail).signals.thinking.rule).toBe("bug-not-described");
      expect(read(HE + tail).signals.thinking.rule).toBe("bug-not-described");
    });
    it.each([`${EN} when the input is empty.`, `${EN}, it returns yesterday`, `${HE} כשהקלט ריק`, "תקן את הכיתוב ב-src/a.ts"])("still takes a condition or a behaviour for one: %s", (goal) => {
      expect(failing(goal)).toEqual([]);
    });

    // Round 3 of the review of #702: only positive evidence counts.
    const CONNECT = said("פונקציית החיבור קורסת כשהקלט ריק.", "בדוק");
    const later = (text: string, asked = "Check again"): EarlierMission => ({ asked, said: text, completed: true });
    it.each<[string, EarlierMission[]]>([
      ...["Fixed parseDate.", "I updated parseDate.", "I rewrote parseDate.", "Done.", "The fix is in.", "I've taken care of parseDate.", "It works now.", "parseDate no longer crashes on Sundays.", "Partially fixed parseDate.", "I could not reproduce it."]
        .map((t): [string, EarlierMission[]] => [`a later look says: ${t}`, [DATES, later(t)]]),
      ["a later mission may have done it", [DATES, later("ok", "Go ahead")]],
      ["a later request asks for it", [DATES, later("Done.", "Can you do it?")]],
      ["one of two in the same place was fixed", [said("parseDate crashes on Sundays and returns the wrong month on Mondays."), later("Fixed parseDate.")]],
      ...["parseDate crashes on Sundays and throws whenever input is empty.", "parseDate crashes on Sundays. Another bug in parseDate is still open.", "parseDate crashes on Sundays and gets stuck whenever the input is empty.", "parseDate throws a TypeError on Sundays and throws a RangeError on Mondays.", "parseDate crashes on Sundays. It fails if the month is 13.", "parseDate crashes on Sundays. The menu is broken too.", "parseDate crashes on Sundays. On Mondays the month is wrong.", "1. parseDate crashes on Sundays\n2. parseDate returns null on Mondays", "parseDate crashes on Sundays, and there is also another issue.", "- parseDate crashes on Sundays - it returns null on Mondays"]
        .map((t): [string, EarlierMission[]] => [`it tells a second one: ${t}`, [said(t)]]),
      ...["Check whether parseDate returns the wrong day.", "parseDate crashes on Sundays?", "Investigate if parseDate returns the wrong day", "I think parseDate crashes on Sundays.", "Someone said parseDate crashes on Sundays", "Is parseDate returning the wrong day"]
        .map((t): [string, EarlierMission[]] => [`nobody saw it: ${t}`, [said("I didn't check.", t)]]),
      ["the agent only guesses", [said("parseDate probably crashes on Sundays.")]],
    ])("is not clear when %s", (_why, missions) => {
      expect(after(EN, missions).signals.thinking).toEqual({ ok: false, rule: "bug-not-described" });
    });
    it.each<[string, EarlierMission[]]>([
      ["it was reported fixed", [CONNECT, later("תיקנתי את פונקציית החיבור.", "בדוק שוב")]],
      ["it was reported fixed, in two languages", [CONNECT, later("I fixed פונקציית החיבור.")]],
      ["it no longer happens", [CONNECT, later("פונקציית החיבור כבר לא קורסת.", "בדוק שוב")]],
      ["there is one more bug", [said("פונקציית החיבור קורסת כשהקלט ריק. יש שם עוד באג.")]],
      ["there is one more bug, in two languages", [said("פונקציית החיבור crashes on empty input. Another bug נשאר.")]],
      ["the next sentence tells a second", [said("פונקציית החיבור קורסת כשהקלט ריק. בנוסף היא מחזירה הפרש.")]],
      ["it was only asked about", [said("לא בדקתי.", "תבדוק אם פונקציית החיבור קורסת כשהקלט ריק")]],
      ["it was only guessed", [said("לא בדקתי.", "אולי פונקציית החיבור קורסת כשהקלט ריק")]],
    ])("is not clear in Hebrew when %s", (_why, missions) => {
      expect(after(HE, missions).signals.thinking).toEqual({ ok: false, rule: "bug-not-described" });
    });
    it.each<[string, string, EarlierMission[]]>([
      ["the fix failed", EN, [DATES, fixed(EN, "I could not fix it.")]],
      ["the fix failed, in Hebrew", HE, [CONNECT, fixed(HE, "לא הצלחתי לתקן.")]],
      ["it came back after a reported fix", EN, [DATES, later("Fixed parseDate."), later("parseDate still crashes on Sundays.")]],
      ["the agent fixed another place", EN, [DATES, later("Fixed the menu component.")]],
      ["another file was fixed", EN, [DATES, fixed("Fix the typo in src/menu.ts")]],
      ["a reported fix left one of two", "Fix the bug", [DATES, MENU, later("Fixed parseDate.")]],
      ["the answer confirms what was asked", EN, [said("parseDate returns the wrong day because it reads UTC.", "Check whether parseDate returns the wrong day.")]],
      ["the answer confirms what was asked, in Hebrew", HE, [said("פונקציית החיבור קורסת כשהקלט ריק.", "תבדוק אם פונקציית החיבור קורסת כשהקלט ריק")]],
      ["the person stated it while asking for a look", HE, [said("כן.", "תבדוק את פונקציית החיבור, היא מחזירה הפרש במקום סכום")]],
    ])("is clear when %s", (_why, goal, missions) => { expect(after(goal, missions).clear).toBe(true); });

    // Round 4 of the review of #702: what works beside a failure is no failure.
    const WORKS = "parseDate returns the correct date.", SAVE = "saveUser crashes on empty input.", LOAD = "loadUser crashes on startup.";
    it.each<[string, string, string]>([
      ["it works and two others fail", EN, `${WORKS} ${SAVE} ${LOAD}`],
      ["the same in two languages", EN, "parseDate מחזירה תאריך תקין. saveUser קורסת כשהקלט ריק. loadUser נתקעת בהפעלה."],
      ["the same in Hebrew", HE, "פונקציית החיבור מחזירה סכום תקין. פונקציית השמירה קורסת כשהקלט ריק. פונקציית הטעינה נתקעת בהפעלה."],
      ["what works is told last", EN, `${SAVE} ${LOAD} ${WORKS}`],
      ["what works is told between", EN, `${SAVE} ${WORKS} ${LOAD}`],
      ["what works is told in the same sentence", EN, "parseDate returns the correct date, but saveUser crashes on empty input and loadUser crashes on startup."],
      ["it works beside one failure, and the other is told apart", EN, `parseDate returns the correct date, but saveUser crashes on empty input. ${LOAD}`],
      ["the same, the other one first", EN, `${LOAD} saveUser crashes on empty input, but parseDate returns the correct date.`],
      ["the same in two languages, told apart", EN, "parseDate מחזירה תאריך תקין, אבל saveUser קורסת כשהקלט ריק. loadUser נתקעת בהפעלה."],
      ["the same in Hebrew, told apart", HE, "פונקציית החיבור מחזירה סכום תקין, אבל פונקציית השמירה קורסת כשהקלט ריק. פונקציית הטעינה נתקעת בהפעלה."],
      ["it works beside one that fails in two ways", EN, `parseDate returns the correct date, but saveUser crashes on empty input and loses data. ${LOAD}`],
      ["it works beside one whose failure names it after the verb", EN, `parseDate returns the correct date, but the export fails in saveUser. ${LOAD}`],
      ["it fails twice, once by the value that breaks it", EN, "parseDate crashes on Sundays and crashes when userId is empty."],
      ["nothing fails", EN, WORKS],
      ["nothing fails, in Hebrew", HE, "פונקציית החיבור מחזירה סכום תקין."],
      ["two others fail", EN, `${SAVE} ${LOAD}`],
    ])("is not clear when %s", (_why, goal, text) => {
      expect(after(goal, [said(text)]).signals.thinking).toEqual({ ok: false, rule: "bug-not-described" });
    });
    it.each<[string, string, string, string]>([
      ["it fails beside others that work", EN, "saveUser returns the new id. parseDate crashes on Sundays. loadUser shows the profile.", "bug-described-earlier"],
      ["the same in Hebrew", HE, "פונקציית השמירה מחזירה מזהה תקין. פונקציית החיבור קורסת כשהקלט ריק.", "bug-described-earlier"],
      ["the failure names a value and not another place", EN, `parseDate crashes when userId is empty. ${SAVE}`, "bug-described-earlier"],
      ["the failure names no place of its own", EN, `parseDate opens the file, but crashes on empty input. ${LOAD}`, "bug-described-earlier"],
      ["the only bug is elsewhere, beside something that works", "Fix the bug in readUser", `${WORKS} ${SAVE}`, "only-bug-in-conversation"],
      ["the next sentence tells how it fails", EN, "parseDate crashes on Sundays. It throws a TypeError.", "bug-described-earlier"],
    ])("is clear when %s", (_why, goal, text, rule) => {
      expect(after(goal, [said(text)])).toMatchObject({ clear: true, signals: { thinking: { ok: true, rule } } });
    });

    it("keeps every failure at its own place, in any order and with any joint", () => {
      const NAMES = ["parseDate", "saveUser", "loadUser"] as const;
      const TELLS = [
        [["parseDate returns the correct date", "parseDate shows today"], ["saveUser crashes on empty input", "saveUser returns the wrong id"], ["loadUser fails on startup"]],
        [["parseDate מחזירה תאריך תקין"], ["saveUser קורסת כשהקלט ריק", "saveUser מחזירה מזהה במקום שם"], ["loadUser נתקעת בהפעלה"]],
      ];
      const JOINTS = [". ", ", but ", " and ", ", ", "; ", " while ", ", אבל ", "\n"];
      const wrong: string[] = [];
      for (const [works, save, load] of TELLS) for (const w of works!) for (const s of save!) for (const l of load!) for (const j1 of JOINTS) for (const j2 of JOINTS) {
        for (const order of [[w, s, l], [w, l, s], [s, w, l], [l, w, s], [s, l, w], [l, s, w]]) {
          const text = `${order[0]}${j1}${order[1]}${j2}${order[2]}.`;
          for (const name of NAMES) if (after(`Fix the bug in ${name}`, [said(text, "Check")]).clear !== (name !== "parseDate")) wrong.push(`${name}: ${text}`);
        }
      }
      expect(wrong).toEqual([]);
    });

    it("infers no bug from a conversation that was cut, and still reads a request that tells its own", () => {
      expect(after(EN, [said("parseDate crashes on Sundays. Another problem is…")], false).signals.thinking.rule).toBe("bug-not-described");
      expect(after(EN, [DATES], false).signals.thinking.rule).toBe("bug-not-described");
      expect(after(`${EN} when the input is empty`, [DATES], false).clear).toBe(true);
    });
    it("reads the form that loses the time zone as two bugs, because nothing says that one explains the other", () => {
      expect(after(EN, [said("The form shows the wrong day. It loses the time zone.")]).clear).toBe(false);
    });
    it.each([" when time permits", " when the sprint ends", " whenever it suits you", " when the office opens", " when CI is green", " if there is budget", " first", " tonight", " because it gives us trouble", ". This must ship tomorrow.", " כשיגיע יום ראשון", " כשתגיע הביתה", " כשהספרינט יסתיים", " אם יש תקציב", " לפני הדמו"])("takes no other condition for a description: %s", (tail) => {
      expect(read(EN + tail).signals.thinking.rule).toBe("bug-not-described");
      expect(read(HE + tail).signals.thinking.rule).toBe("bug-not-described");
    });
    it.each([`${EN} if the list is empty`, `${EN} when the month is 13`, `${EN}: it crashes on Sundays`, `${EN}: the last day is skipped`, `${EN}. Empty strings must produce null.`, `${EN}. ${"The form sends an empty string for an optional date. ".repeat(76)}Empty strings must produce null.`, `${HE} אם הרשימה ריקה`, `${HE} when the input is empty`, `${HE}. מחרוזת ריקה צריכה להחזיר null.`])("takes a state of the input or an expected result for one: %s", (goal) => {
      expect(failing(goal)).toEqual([]);
    });

    it("counts the difficulty, place and risk that the earlier description tells", () => {
      expect(after(EN, [said("parseDate returns yesterday instead of today because of a race condition.")]).signals.thinking).toEqual({ ok: false, rule: "hard-work" });
      expect(after(EN, [said("parseDate returns the wrong day only on the production server.")]).signals.environment.ok).toBe(false);
      expect(after("Fix the bug", [said("The page shows yesterday instead of today.")]).signals.target).toEqual({ ok: false, rule: "no-named-place" });
      // Text about a bug does not reach a request for something else.
      expect(after("Rename the variable `x` to `count` in src/a.ts", [said("There is a race condition.")]).clear).toBe(true);
    });

    it("answers quickly on a hostile conversation", () => {
      for (const piece of ["bug ", "it fails. ", "the a function ", "wrong when ", "- ", "באג כשהוא ", "a", " ", "a crashes and ", "קורסת ו", "should but ", "when if ", "another ", "? ", "x is "]) {
        const text = piece.repeat(4_000).slice(0, 4_000);
        const started = performance.now();
        after(EN, Array.from({ length: 5 }, (_, i) => said(`${i} ${text.slice(0, 600)}`, text.slice(0, 300))));
        expect(performance.now() - started, JSON.stringify(piece)).toBeLessThan(500);
      }
    });
  });

  it("does not read a text that is too long, and answers quickly on hostile ones", () => {
    expect(read(`Fix src/a.ts ${"x ".repeat(MAX_CLEAR_TASK_CHARS)}`)).toMatchObject({ clear: false, signals: { target: { rule: "too-long-to-read" } } });
    for (const piece of ["the a ", "a", "a_", "aB", "/a.", " ", ", ", "and ", "- ", "\n", "live a ", "all the a ", "error: \"", "ותוסיף ", "כל ה", "the the-", "GET /a", "../", "/tmp/", "a/", "~", "without ", "do not run ", "אל ", "ללא ", "fix it. ", "fix a. ", "also ", "please also ", "fix the bug ", "fix a", "תקן את ", "so it works ", "when ", "when you ", "skip ", "do not run ", "tests not ", "ב/", "אם ", "in a.ts ", "file /api/", "when the ", "run no ", "must be ", "abcde. ", "\\\\"]) {
      const started = performance.now();
      read(piece.repeat(MAX_CLEAR_TASK_CHARS).slice(0, MAX_CLEAR_TASK_CHARS));
      expect(performance.now() - started, JSON.stringify(piece)).toBeLessThan(500);
    }
  });
});

describe("the clear label in a routing decision", () => {
  const input = { intent: work("Fix the typo in src/a.ts"), projectChecks: { kinds: CHECKS }, harness: "claude-code", offered: ["opus", "sonnet"], free: true };
  it("is a shadow that says what the clear rule would have asked for", () => {
    expect(CLEAR_TASK_ROWS).toEqual({ "claude-code": { first: { model: "sonnet", effort: "medium" }, next: { model: "opus", effort: "medium" } } });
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
  it("chooses only with the rule on, and says what takes over", () => {
    const first = shadowTaskClear({ ...input, rule: {} });
    expect(first).toMatchObject({ shadow: false, choice: { step: "first", selector: "sonnet", effort: "medium", next: { selector: "opus", effort: "medium" } } });
    expect(first).not.toHaveProperty("wouldChoose");
    // After the checks failed the task moves up whatever its text reads like now, and never without the rule.
    expect(shadowTaskClear({ ...input, projectChecks: undefined, free: false, rule: { failedFirst: true } })).toMatchObject({ clear: false, shadow: false, choice: { step: "after-failed-checks", selector: "opus", effort: "medium" } });
    expect(shadowTaskClear({ ...input, harness: "codex", rule: { failedFirst: true } })).not.toHaveProperty("choice");
  });
  it.each([
    ["another rule holds it", { rule: { held: () => "small-task-rule" as const } }, "small-task-rule"],
    ["the model that takes over is not offered", { offered: ["sonnet"], rule: {} }, "next-model-not-offered"],
    ["Sonnet is not offered", { offered: ["opus"], rule: {} }, undefined],
    ["a person picked the model", { free: false, rule: {} }, undefined],
    ["it is not clear", { projectChecks: undefined, rule: {} }, undefined],
  ])("with the rule on, chooses nothing when %s", (_why, more, held) => {
    const r = shadowTaskClear({ ...input, ...more });
    expect(r).not.toHaveProperty("choice");
    expect([r.shadow, r.held]).toEqual([true, held]);
  });
  it("names no model for a task that is not clear", () => {
    expect(shadowTaskClear({ ...input, projectChecks: undefined })).not.toHaveProperty("wouldChoose");
  });
});
