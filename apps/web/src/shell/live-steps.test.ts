import { describe, expect, it } from "vitest";
import type { TaskEvent } from "../api.js";
import { MAX_LINES, changedLines, diffLines, elapsed, filesChanged, liveNow, liveSteps } from "./live-steps.js";

let seq = 0;
const ev = (type: string, payload: Record<string, unknown> | null = null, summary = type): TaskEvent =>
  ({ run_id: "r1", seq: ++seq, ts: "2026-12-25T12:00:00.000Z", type, phase: null, summary, payload, assistant_id: "personal-claude" });
const call = (id: string, tool: string, input: Record<string, unknown> = {}) => ev("tool.started", { toolUseId: id, tool, input });
const done = (id: string, more: Record<string, unknown> = {}) => ev("tool.completed", { toolUseId: id, ...more });
const thought = (text: string) => ev("message", { text, kind: "reasoning" });
const drawn = (lines: Array<{ sign: string; text: string }> | undefined) => lines?.map(l => l.sign + l.text);

describe("the steps of a Claude run", () => {
  it("joins a call and its result, and shows the lines an edit changed once", () => {
    const [step, ...rest] = liveSteps([
      call("e", "Edit", { file_path: "/w/src/a.ts", old_string: "one\ntwo\nthree", new_string: "one\n2\n2b\nthree" }), done("e"),
      ev("file.changed", { path: "/w/src/a.ts", kind: "update", tool: "Edit" })], false);
    expect(rest).toEqual([]);
    expect(step).toMatchObject({ kind: "edit", title: "Edited a.ts", state: "done", added: 2, removed: 1 });
    expect(step!.block!.head).toBe("/w/src/a.ts");
    expect(drawn(step!.block!.lines)).toEqual([" one", "-two", "+2", "+2b", " three"]);
  });
  it("shows a command with what it printed, named by the agent's own words", () => {
    const [step] = liveSteps([call("b", "Bash", { command: "pnpm test", description: "Run the tests" }), done("b", { output: "3 passed\n" })], false);
    expect(step).toMatchObject({ kind: "run", title: "Run the tests", block: { head: "$ pnpm test" } });
    expect(drawn(step!.block!.lines)).toEqual([" 3 passed"]);
  });
  it("shows the start and the end of a long output, and a file the command wrote as its own step", () => {
    const output = Array.from({ length: MAX_LINES + 30 }, (_, i) => `line ${i}`).join("\n");
    const steps = liveSteps([call("b", "Bash", { command: "make notes" }), done("b", { output }),
      ev("file.changed", { path: "/w/notes.md", kind: "create", diff: "@@ -0,0 +1 @@\n+hello" })], false);
    expect(steps.map(s => s.title)).toEqual(["Ran a command", "Edited notes.md"]);
    const lines = drawn(steps[0]!.block!.lines)!;
    expect(lines).toHaveLength(MAX_LINES);
    expect([lines[0], lines[40], lines.at(-1)]).toEqual([" line 0", " … 31 more lines …", ` line ${MAX_LINES + 29}`]);
    expect(steps[0]!.block!.more).toBe(0);
    expect(steps[1]).toMatchObject({ kind: "edit", added: 1, removed: 0 });
    expect(drawn(steps[1]!.block!.lines)).toEqual(["+hello"]);
  });
  it("groups files read one after another and keeps a file once", () => {
    const steps = liveSteps([call("1", "Read", { file_path: "/a.ts" }), done("1"), call("2", "Read", { file_path: "/b.ts" }), done("2"),
      call("3", "Read", { file_path: "/a.ts" }), done("3"), thought("Now the edit."), call("4", "Read", { file_path: "/c.ts" }), done("4")], false);
    expect(steps.map(s => s.title)).toEqual(["Read 2 files", "Now the edit", "Read c.ts"]);
    expect(drawn(steps[0]!.block!.lines)).toEqual([" /a.ts", " /b.ts"]);
  });
  it("says a refused edit failed, with the reason, and counts no lines for it", () => {
    const [step] = liveSteps([call("e", "Edit", { file_path: "/a.ts", old_string: "x", new_string: "y" }), ev("tool.failed", { toolUseId: "e", error: "Not found" })], false);
    expect(step).toMatchObject({ title: "Could not edit a.ts", state: "failed", text: "Not found" });
    expect(step!.added).toBeUndefined();
  });
  it("titles a thought by its first sentence and keeps all of it under the row", () => {
    const [long, short] = liveSteps([thought("**Looking at src**\n\nThen the tests."), thought("Small ask.")], false);
    expect(long).toMatchObject({ kind: "thought", title: "Looking at src", text: "**Looking at src**\n\nThen the tests." });
    expect(short!.title).toBe("Small ask");
    expect(short!.text).toBeUndefined();
  });
  it("never lists the answer as a step", () => {
    const events = [ev("message", { text: "Reading first" }), ev("message", { text: "Done" })];
    expect(liveSteps(events, true).map(s => s.title)).toEqual(["Reading first"]);
  });
  it("cuts a very long block and says how much is left out", () => {
    const [step] = liveSteps([call("w", "Write", { file_path: "/a", content: "x\n".repeat(MAX_LINES + 5) })], false);
    expect(step!.block).toMatchObject({ more: 5 });
    expect(step!.added).toBe(MAX_LINES + 5);
  });
});

describe("the steps of a Codex run", () => {
  it("shows a changed file with its diff, a failed command, and an outside tool that reports only its end", () => {
    const steps = liveSteps([
      ev("tool.started", { toolUseId: "c", tool: "shell", command: "ls x" }), ev("tool.completed", { toolUseId: "c", tool: "shell", command: "ls x", exitCode: 2, output: "no x" }),
      ev("file.changed", { path: "src/a.ts", kind: "update", ok: true, diff: "@@ -1,2 +1,2 @@\n one\n-two\n+2\n" }),
      ev("file.changed", { path: "src/b.ts", kind: "update", ok: true }),
      ev("tool.completed", { toolUseId: "m", tool: "mcp:docs.find_page" })], false);
    expect(steps.map(s => [s.kind, s.title, s.state])).toEqual([["run", "Ran a command", "failed"], ["edit", "Edited a.ts", "done"], ["edit", "Edited b.ts", "done"], ["tool", "Used find page in docs", "done"]]);
    expect(drawn(steps[1]!.block!.lines)).toEqual([" one", "-two", "+2"]);
    expect(steps[2]!.block).toBeUndefined();
  });
  it("reads a new file's bare text as added lines, even when the file holds a diff-like line", () => {
    expect(drawn(diffLines("a\n+b\n", "add"))).toEqual(["+a", "++b"]);
    expect(drawn(diffLines("a\n", "delete"))).toEqual(["-a"]);
  });
});

describe("the line over the answer", () => {
  it("names what is open now, and thinking between two steps", () => {
    expect(liveNow([])).toBeNull();
    const open = [call("r", "Read", { file_path: "/w/api.ts" })];
    expect(liveNow(liveSteps(open, false))).toBe("Reading api.ts");
    expect(liveNow(liveSteps([...open, done("r")], false))).toBe("Thinking");
    expect(liveNow(liveSteps([...open, done("r"), call("b", "Bash", { command: "ls" })], false))).toBe("Running a command");
  });
  it("a call that carries no id is open only while it is the newest event", () => {
    const bare = ev("tool.started", { tool: "Read" });
    expect(liveNow(liveSteps([bare], false))).toBe("Reading files");
    expect(liveNow(liveSteps([bare, ev("message", { text: "x" })], false))).toBe("Thinking");
  });
  it("counts each changed file once, and only saved ones", () => {
    const changed = (path: string, ok?: boolean) => ev("file.changed", { path, ...(ok === undefined ? {} : { ok }) });
    expect(filesChanged([])).toBe("");
    expect(filesChanged([changed("a"), changed("a", true), changed("b", false)])).toBe("1 file changed");
    expect(filesChanged([changed("a"), changed("b")])).toBe("2 files changed");
  });
  it("writes the clock, and nothing for a time it cannot read", () => {
    const at = Date.parse("2026-12-25T12:00:00Z");
    expect([16, 65, 3700].map(s => elapsed("2026-12-25T12:00:00Z", at + s * 1000))).toEqual(["16 s", "1 min 5 s", "1 h 1 min"]);
    expect(elapsed(undefined, at)).toBe("");
  });
});

it("a replacement with nothing in common is all removed, then all added", () => {
  expect(drawn(changedLines("a", "b"))).toEqual(["-a", "+b"]);
  expect(drawn(changedLines("", "b"))).toEqual(["+b"]);
});

it("a question from the agent reads as a question, not as a tool", () => {
  expect(liveSteps([call("q", "AskUserQuestion", { questions: [] })], false)[0]).toMatchObject({ kind: "asked", title: "Asked you a question", state: "working" });
});
