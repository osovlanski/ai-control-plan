/** What a command changed in a worktree, read without touching the task's own index, branch or repository. */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AssistantId, NormalizedEvent, RunId } from "@agent-plane/core";
import { CommandChanges } from "../src/repo/command-changes.js";
import { bootRig } from "./helpers/composer-cockpit.js";
import { eventually } from "./helpers/wait.js";

let root: string, repo: string, tree: string, watch: CommandChanges;
const git = (...args: string[]) => execFileSync("git", ["-C", tree, ...args], { encoding: "utf8", stdio: "pipe" });
const write = (file: string, text: string) => writeFileSync(join(tree, file), text);

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "agent-plane-changes-"));
  repo = join(root, "repo"); tree = join(root, "tree");
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  writeFileSync(join(repo, "a.txt"), "one\ntwo\n");
  writeFileSync(join(repo, ".gitignore"), "node_modules\n.env\n");
  for (const args of [["add", "."], ["-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-qm", "first"], ["worktree", "add", "-q", "-b", "task/x", tree]])
    execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" });
  write("before.txt", "already here\n");
  watch = await CommandChanges.watch(repo, tree);
});
afterEach(() => { watch.close(); rmSync(root, { recursive: true, force: true }); });

it("reports new, changed and deleted files with their diff, once", async () => {
  write("a.txt", "one\nTWO\n");
  write("דף חדש.md", "hello\n");
  rmSync(join(tree, "before.txt"));
  const status = git("status", "--porcelain");
  expect(await watch.take()).toEqual([
    { path: "a.txt", kind: "update", diff: "@@ -1,2 +1,2 @@\n one\n-two\n+TWO" },
    { path: "before.txt", kind: "delete", diff: "@@ -1 +0,0 @@\n-already here" },
    { path: "דף חדש.md", kind: "create", diff: "@@ -0,0 +1 @@\n+hello" },
  ]);
  expect(await watch.take()).toEqual([]);
  expect(git("status", "--porcelain")).toBe(status);
  expect(git("count-objects").trim()).toMatch(/^4 objects/); // the first commit's four: ours went elsewhere
});

it("leaves out ignored files and what the provider already told", async () => {
  mkdirSync(join(tree, "node_modules")); write("node_modules/x.js", "1"); write(".env", "TOKEN=FAKE-not-real");
  expect(await watch.take()).toEqual([]);
  write("a.txt", "edited by a tool\n");
  await watch.settle();
  write("b.bin", "\0\x01");
  expect(await watch.take()).toEqual([{ path: "b.bin", kind: "create" }]);
});

it("names at most 50 files, and without diffs when there are more", async () => {
  for (let i = 0; i < 60; i++) write(`f${i}.txt`, "x\n");
  const files = await watch.take();
  expect(files).toHaveLength(50);
  expect(files.some((f) => f.diff)).toBe(false);
});

it("follows no .git an agent planted, and refuses a folder the plane never registered", async () => {
  rmSync(join(tree, ".git")); execFileSync("git", ["init", "-q", tree]);
  execFileSync("git", ["-C", tree, "config", "core.fsmonitor", `touch ${join(root, "ran")}; false`]);
  write("a.txt", "x\n");
  await watch.take().catch(() => undefined);
  expect(existsSync(join(root, "ran"))).toBe(false);
  await expect(CommandChanges.watch(repo, root)).rejects.toThrow(/no plane-owned git dir/);
});

it("puts a file that a command wrote on the run's own timeline, after the command", async () => {
  const A = "fake-a" as AssistantId;
  const rig = await bootRig({ assistants: { [A]: { provider: "fake" } }, enabled: false, configure: (c) => { c.execution.harnessModes.single = true; } });
  try {
    for (const [k, v] of [["user.name", "Test"], ["user.email", "test@example.invalid"]]) execFileSync("git", ["-C", rig.repo, "config", k!, v!]);
    const adapter = rig.built.registry.adapter(A);
    let workdir = "";
    const start = adapter.start.bind(adapter), events = adapter.events.bind(adapter);
    vi.spyOn(adapter, "start").mockImplementation((run, ...rest) => { workdir = run.workdir; return start(run, ...rest); });
    vi.spyOn(adapter, "events").mockImplementation(async function* (handle) {
      const step = (type: NormalizedEvent["type"], payload: Record<string, unknown>): NormalizedEvent => ({ runId: handle.runId as RunId, ts: new Date().toISOString(), type, summary: type, payload });
      let first = true;
      for await (const event of events(handle)) {
        yield event;
        if (!first) continue;
        first = false;
        yield step("tool.started", { toolUseId: "e1", tool: "Write", input: {} });
        writeFileSync(join(workdir, "tool.md"), "by a tool\n");
        yield step("tool.completed", { toolUseId: "e1" });
        yield step("file.changed", { path: join(workdir, "tool.md"), kind: "create", tool: "Write" });
        yield step("tool.started", { toolUseId: "b1", tool: "Bash", input: { command: "make notes" } });
        writeFileSync(join(workdir, "notes.md"), "from a command\n");
        yield step("tool.completed", { toolUseId: "b1", output: "ok" });
      }
    });
    const { taskId } = rig.built.tasks.create({ goal: "write notes", repoPath: rig.repo });
    const res = await rig.built.app.inject({ method: "POST", url: `/api/tasks/${taskId}/start`, headers: rig.auth(), payload: {} });
    expect(res.statusCode, res.body).toBe(200);
    await eventually(() => expect(rig.built.tasks.get(taskId)!.state).toBe("COMPLETED"), { interval: 20 });
    const told = (await rig.built.app.inject({ method: "GET", url: `/api/tasks/${taskId}/events`, headers: rig.auth() })).json() as { events?: Array<{ type: string; payload: unknown }> };
    const list = (Array.isArray(told) ? told : told.events!) as Array<{ type: string; payload: { toolUseId?: string; path?: string } }>;
    const changed = list.filter((e) => e.type === "file.changed" && e.payload.path?.startsWith(workdir)); // the fake reports one of its own
    expect(changed.map((e) => e.payload)).toEqual([
      { path: join(workdir, "tool.md"), kind: "create", tool: "Write" },
      { path: join(workdir, "notes.md"), kind: "create", diff: "@@ -0,0 +1 @@\n+from a command" },
    ]);
    expect(list.indexOf(changed[1]!)).toBe(list.findIndex((e) => e.type === "tool.completed" && e.payload.toolUseId === "b1") + 1);
  } finally {
    await rig.built.orchestrator.shutdown();
    await rig.close();
    vi.restoreAllMocks();
  }
});
