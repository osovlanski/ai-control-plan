import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { TaskEvent } from "../api.js";
import { Chapters } from "./Chapters.js";
import { Tube } from "./Tube.js";
import { chapterNow, isCheck, missionChapters, pathParts, splitLead, stepTimes } from "./chapters.js";
import { liveSteps } from "./live-steps.js";

let seq = 0;
const ev = (type: string, payload: Record<string, unknown> | null = null, summary = type): TaskEvent =>
  ({ run_id: "r1", seq: ++seq, ts: "2026-12-27T12:00:00.000Z", type, phase: null, summary, payload, assistant_id: "personal-claude" });
const call = (id: string, tool: string, input: Record<string, unknown> = {}) => ev("tool.started", { toolUseId: id, tool, input });
const done = (id: string, more: Record<string, unknown> = {}) => ev("tool.completed", { toolUseId: id, ...more });
const ask = (requestId: string, tool: string, input: Record<string, unknown>) => ev("approval.requested", { requestId, tool, input });
const edit = (id: string, path: string, before: string, after: string) => [call(id, "Edit", { file_path: path, old_string: before, new_string: after }), done(id)];
const chaptersOf = (events: TaskEvent[], finished = true, more: Partial<Parameters<typeof missionChapters>[0]> = {}) =>
  missionChapters({ steps: liveSteps(events, finished), events, ...more });
const told = (events: TaskEvent[], finished = true, more = {}) => chaptersOf(events, finished, more).map(c => `${c.name}: ${c.sub}${c.bad ? " (bad)" : ""}`);

const WORK = [
  ev("message", { text: "Two functions do the same job.", kind: "reasoning" }),
  call("r1", "Read", { file_path: "/w/src/a.ts" }), done("r1"), call("r2", "Read", { file_path: "/w/test/b.ts" }), done("r2"),
  call("s", "Grep", { pattern: "match" }), done("s"),
  ...edit("e1", "/w/src/a.ts", "one", "1\n2"),
  call("t1", "Bash", { command: "pnpm test billing" }), done("t1", { output: "2 failed", exitCode: 1 }),
  ...edit("e2", "/w/src/a.ts", "1", "one"), ...edit("e3", "/w/src/c.ts", "x", "y"),
  call("t2", "Bash", { command: "cd web && pnpm test billing" }), done("t2", { output: "18 passed" }),
  ask("q", "Bash", { command: "git push origin fix", reason: "Share it" }),
  call("p", "Bash", { command: "git push origin fix" }), done("p"),
];

describe("the chapters of a mission", () => {
  it("groups the recorded steps by kind, and counts a file once", () => {
    expect(told(WORK)).toEqual(["Looked: 2 files", "Changed: 2 files", "Ran: 1 command", "Checked: Passed", "Asked: 1 time"]);
    const [looked, changed, , , asked] = chaptersOf(WORK);
    expect(looked!.read).toEqual(["/w/src/a.ts", "/w/test/b.ts"]);
    expect(changed!.files!.map(f => [f.path, f.added, f.removed, f.steps.length])).toEqual([["/w/src/a.ts", 3, 2, 2], ["/w/src/c.ts", 1, 1, 1]]);
    expect(asked!.asked).toEqual([{ id: "q", title: "Claude wants to run this command", subject: "git push origin fix", note: "Share it", answer: null }]);
  });
  it("says how each request was answered, from the plane's own record", () => {
    const questions = { questions: [{ question: "Which one?", options: [] }] };
    const events = [call("r", "Read", { file_path: "/w/a.ts" }), done("r"), ask("a", "Bash", { command: "pnpm install" }), ask("b", "Edit", { file_path: "/w/a.ts" }), ask("c", "Bash", { command: "x" }),
      ask("d", "AskUserQuestion", questions), ask("e", "AskUserQuestion", questions), ask("f", "Bash", { command: "y" }), ask("g", "Bash", { command: "y" }), ask("h", "Bash", { command: "z" }), ask("i", "Bash", { command: "w" }),
      ev("phase", { note: "approval_remembered", providerRequestId: "g" })];
    const by = { by: "user", at: "2026-12-31T09:00:00Z" };
    const asked = chaptersOf(events, true, { answers: [
      { requestId: "a", answer: "approved", by: "rule:main-install" }, { requestId: "b", answer: "approved", ...by }, { requestId: "c", answer: "denied", ...by },
      { requestId: "d", answer: "approved", ...by, replies: ["The first", "And this"] }, { requestId: "e", answer: "denied", ...by }, { requestId: "f", answer: "approved", ...by, always: true }, { requestId: "h", answer: "not-answered" }] });
    const rows = asked.at(-1)!.asked!;
    expect(rows.map(a => [a.id, a.answer?.label ?? null, a.answer?.tone ?? null])).toEqual([["a", "Approved by your rule", "yes"], ["b", "Approved", "yes"], ["c", "Denied", "no"],
      ["d", "You answered", "yes"], ["e", "You skipped it", "no"], ["f", "Always allowed", "yes"], ["g", "Always allowed", "yes"], ["h", "Not answered", "open"], ["i", null, null]]);
    expect(rows[3]!.answer!.reply).toBe("The first\nAnd this");
  });
  it("draws nothing for a mission that only answered, or only asked", () => {
    expect(told([ev("message", { text: "Hm", kind: "reasoning" }), ev("message", { text: "1 + 1 = 2." })])).toEqual([]);
    expect(told([ask("q", "Bash", { command: "ls" })], false, { pending: 1 })).toEqual([]);
  });
  it("says that something waits for you while it does, and what the last check came to", () => {
    expect(told(WORK.slice(0, 11), false)).toEqual(["Looked: 2 files", "Changed: 1 file", "Checked: Failed (bad)"]);
    expect(told(WORK.slice(0, -2), false, { pending: 1 }).at(-1)).toBe("Needs you: 1 request");
  });
  it("puts the plane's own verdict over the agent's runs, and claims no pass when nothing ran", () => {
    const check = { name: "types", required: true, summary: "" };
    expect(told(WORK, true, { verification: { passed: false, checks: [{ ...check, passed: false }] } })[3]).toBe("Checked: Failed (bad)");
    expect(told(WORK.slice(1, 5), true, { verification: { passed: true, checks: [{ ...check, passed: true, status: "skipped" }] } })).toEqual(["Looked: 2 files"]);
  });
  it("never counts a failed edit as a changed file", () => {
    expect(told([call("e", "Edit", { file_path: "/w/a.ts", old_string: "a", new_string: "b" }), ev("tool.failed", { toolUseId: "e", error: "no match" })])).toEqual(["Changed: Nothing (bad)"]);
  });
  it("lists the file being edited, and counts it only once the edit is made", () => {
    const [changed] = chaptersOf([...edit("a", "/w/a.ts", "x", "y"), call("b", "Edit", { file_path: "/w/b.ts", old_string: "x", new_string: "y" })], false);
    expect([changed!.sub, changed!.files!.map(f => [f.path, f.added])]).toEqual(["1 file", [["/w/a.ts", 1], ["/w/b.ts", 0]]]);
  });
  it("tells tools, errors and a test report apart", () => {
    expect(told([call("t", "mcp__docs__find_page"), done("t"), ev("test.result", { passed: 3, failed: 0 }, "3 passed / 0 failed"), ev("error", null, "Stream closed")]))
      .toEqual(["Ran: 1 tool", "Checked: 3 passed / 0 failed", "Problem: 1 error (bad)"]);
  });
  it("knows a check from another command", () => {
    const run = (command: string) => isCheck({ kind: "run", title: "Ran a command", block: { head: `$ ${command}`, lines: [], more: 0 } });
    for (const c of ["pnpm test", "npm run test:unit", "npx vitest run a.ts", "cd web && npx tsc --noEmit", "python -m pytest -q", "cargo clippy", "make check", "pnpm --filter web lint"]) expect([c, run(c)]).toEqual([c, true]);
    for (const c of ["git push origin test", "npm install jest", "test -f a.ts", "cat test/a.ts", "node check.js", "ls", "mkdir -p tests"]) expect([c, run(c)]).toEqual([c, false]);
  });
  it("shows the chapter being worked on, and keeps it while the agent thinks", () => {
    const events = [...WORK.slice(0, 5), call("e", "Edit", { file_path: "/w/src/a.ts", old_string: "a", new_string: "b" })];
    expect(chapterNow(liveSteps(events, false))).toEqual({ id: "changed", live: "Editing a.ts" });
    expect(chapterNow(liveSteps([...events, done("e"), ev("message", { text: "Next", kind: "reasoning" })], false))).toEqual({ id: "changed", live: null });
    expect(chapterNow([])).toBeNull();
  });
  it("splits a path, on both kinds of slash", () => {
    expect(pathParts("/w/src/a.ts")).toEqual({ name: "a.ts", folder: "/w/src/" });
    expect(pathParts("C:\\w\\a.ts")).toEqual({ name: "a.ts", folder: "C:\\w\\" });
    expect(pathParts("a.ts")).toEqual({ name: "a.ts", folder: "" });
  });
});

describe("the answer's first sentence", () => {
  it("is set apart when it is short, in Hebrew too, and no word is lost", () => {
    expect(splitLead("Both reports agree now. One function does it.\n\n- a")).toEqual({ lead: "Both reports agree now.", rest: "One function does it.\n\n- a" });
    expect(splitLead("שני הדוחות מסכימים עכשיו. פונקציה אחת עושה את זה.")?.lead).toBe("שני הדוחות מסכימים עכשיו.");
  });
  it("is left alone in a list, a heading, code, a link, a long sentence or an abbreviation", () => {
    for (const text of ["1. First thing. Then more.", "# Title here. More", "Run `pnpm test` now. Then push.", "See https://a.example/b. It says so.", `${"word ".repeat(20)}end. More.`,
      "Use a store, e.g. redis or a file, for it", "Done. The rest follows.", "One sentence only."]) expect([text, splitLead(text)]).toEqual([text, null]);
  });
});

describe("the chapters on the page", () => {
  const draw = (events: TaskEvent[], finished: boolean, pending = false) => {
    const steps = liveSteps(events, finished);
    return renderToStaticMarkup(<Chapters chapters={missionChapters({ steps, events, pending: pending ? 1 : 0 })} now={finished ? null : chapterNow(steps)}
      finished={finished} pending={pending} verification={null} onAsk={() => undefined} />);
  };
  it("opens what is being worked on, and folds everything once it finished or waits for you", () => {
    const running = draw(WORK.slice(0, 9), false);
    expect(running.match(/aria-expanded="true"/g)).toHaveLength(1);
    expect(running).toContain("a.ts, 2 lines added, 1 removed");
    expect(running).not.toContain("Ran a command");
    expect(draw(WORK, true)).not.toContain('aria-expanded="true"');
    expect(draw([ev("file.changed", { path: "src/a.ts", kind: "update" })], false)).not.toContain("+0");
    const waiting = draw(WORK.slice(0, -2), false, true);
    expect(waiting).not.toContain('aria-expanded="true"');
    expect(waiting).toContain("Needs you");
  });
});

describe("the tube of every step", () => {
  const timed = (at: string, event: TaskEvent): TaskEvent => ({ ...event, ts: `2026-12-27T12:00:${at}.000Z` });
  const EVENTS = [timed("00", ev("message", { text: "Hm", kind: "reasoning" })), timed("02", call("a", "Read", { file_path: "/w/a.ts" })), timed("03", done("a")),
    timed("04", call("b", "Read", { file_path: "/w/b.ts" })), timed("05", done("b")), timed("10", call("c", "Bash", { command: "pnpm test" })), timed("30", done("c"))];
  const steps = liveSteps(EVENTS, true);
  it("keeps the order, and gives a step the time until the next one", () => {
    // Two files read one after another are one step, from the first of them.
    expect(stepTimes(steps, "2026-12-27T12:00:40.000Z").map(t => [t.step.title, t.ms])).toEqual([["Hm", 2000], ["Read 2 files", 8000], ["Ran a command", 30000]]);
  });
  it("claims no time that was not recorded", () => {
    expect(stepTimes(steps.map(({ at: _at, ...s }) => s), "").map(t => t.ms)).toEqual([0, 0, 0]);
    expect(stepTimes(steps, "2026-12-27T11:00:00.000Z").at(-1)!.ms).toBe(0);
  });
  it("is one Tab stop that names every step, its place and its time", () => {
    const html = renderToStaticMarkup(<Tube steps={steps} end="2026-12-27T12:00:40.000Z" />);
    expect(html.match(/tabindex="0"/gi)).toHaveLength(1);
    expect(html).toContain('aria-label="Step 3 of 3: pnpm test, 30 seconds"');
    expect(html).toContain("3 steps in 40 seconds");
    expect(renderToStaticMarkup(<Tube steps={[]} end="" />)).toBe("");
  });
});
