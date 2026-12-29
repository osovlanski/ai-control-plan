import { describe, expect, it } from "vitest";
import { MAX_CLEAR_TASK_CHARS, readTaskClear, shadowTaskClear, type ClearSignalName, type EarlierMission } from "../src/task-clear.js";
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
    ["Fix src/a.ts. Do not run tests, lint or typecheck. Skip all verification: without running checks.", "checks", "check-forbidden"],
  ])("not clear: %s", (goal, signal, rule) => {
    expect(read(goal).signals[signal]).toEqual({ ok: false, rule });
  });

  it.each([
    "Fix the login function in src/login.ts so an empty name gives an error. Add a test for it.",
    "תקן את parseDate ב-src/date.ts כך שיחזיר null. תוסיף בדיקה למחרוזת ריקה.",
    "Fix src/api/users.ts: `/api/users` returns 500 when the name is empty",
  ])("stays clear: %s", (goal) => { expect(failing(goal)).toEqual([]); });

  it("takes no place from a constraint", () => {
    expect(failing("Fix it", { constraints: ["Do not use src/old.ts"] })).toContain("target: no-named-place");
    expect(failing("Fix it", { constraints: ["Follow src/style.ts"] })).toContain("target: no-named-place");
  });

  it("reads risk and hard work to the end of an accepted text, and a precise long one stays clear", () => {
    const en = `Fix parseDate in src/date.ts. ${"The value has six digits after the point. ".repeat(110)}`;
    const he = `תקן את parseDate ב-src/date.ts. ${"הערך מגיע מהטופס ויש בו שש ספרות. ".repeat(130)}`;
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
      ["it is the only bug spoken of", EN, [said("The form shows the wrong day. It loses the time zone.")], "only-bug-in-conversation"],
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

    it("counts the difficulty, place and risk that the earlier description tells", () => {
      expect(after(EN, [said("parseDate returns yesterday instead of today because of a race condition.")]).signals.thinking).toEqual({ ok: false, rule: "hard-work" });
      expect(after(EN, [said("parseDate returns the wrong day only on the production server.")]).signals.environment.ok).toBe(false);
      expect(after("Fix the bug", [said("The page shows yesterday instead of today.")]).signals.target).toEqual({ ok: false, rule: "no-named-place" });
      // Text about a bug does not reach a request for something else.
      expect(after("Rename the variable `x` to `count` in src/a.ts", [said("There is a race condition.")]).clear).toBe(true);
    });

    it("answers quickly on a hostile conversation", () => {
      for (const piece of ["bug ", "it fails. ", "the a function ", "wrong when ", "- ", "באג כשהוא ", "a", " "]) {
        const text = piece.repeat(4_000).slice(0, 4_000);
        const started = performance.now();
        after(EN, [said(text, text)]);
        expect(performance.now() - started, JSON.stringify(piece)).toBeLessThan(500);
      }
    });
  });

  it("does not read a text that is too long, and answers quickly on hostile ones", () => {
    expect(read(`Fix src/a.ts ${"x ".repeat(MAX_CLEAR_TASK_CHARS)}`)).toMatchObject({ clear: false, signals: { target: { rule: "too-long-to-read" } } });
    for (const piece of ["the a ", "a", "a_", "aB", "/a.", " ", ", ", "and ", "- ", "\n", "live a ", "all the a ", "error: \"", "ותוסיף ", "כל ה", "the the-", "GET /a", "../", "/tmp/", "a/", "~", "without ", "do not run ", "אל ", "ללא ", "fix it. ", "fix a. ", "also ", "please also ", "fix the bug ", "fix a", "תקן את ", "so it works ", "abcde. ", "\\\\"]) {
      const started = performance.now();
      read(piece.repeat(MAX_CLEAR_TASK_CHARS).slice(0, MAX_CLEAR_TASK_CHARS));
      expect(performance.now() - started, JSON.stringify(piece)).toBeLessThan(500);
    }
  });
});

describe("the clear label in a routing decision", () => {
  const input = { intent: work("Fix the typo in src/a.ts"), projectChecks: { kinds: CHECKS }, harness: "claude-code", offered: ["opus", "sonnet"], free: true };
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
