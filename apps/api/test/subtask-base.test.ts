/**
 * A subtask that waits on a sibling starts from that sibling's work, on both execution paths. The
 * fake adapter writes no files, so each start here writes one before the fake run begins, which is
 * what a real coding agent leaves behind: an uncommitted change in the task's worktree.
 */
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AssistantId } from "@agent-plane/core";
import { bootRig, type Rig } from "./helpers/composer-cockpit.js";
import { eventually } from "./helpers/wait.js";

const A = "fake-a" as AssistantId;
let rig: Rig;
/** What each part found in its worktree when it started, by the part's name. */
let seen: Record<string, string[]>;
const FILES = ["code", "tests", "docs", "other"];

async function boot(harness: boolean) {
  rig = await bootRig({ assistants: { [A]: { provider: "fake" } }, enabled: false, configure: (c) => { c.execution.harnessModes.single = harness; } });
  // A CI runner has no git identity, and without one git refuses the plane's checkpoint commits.
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  seen = {};
  const adapter = rig.built.registry.adapter(A);
  const start = adapter.start.bind(adapter);
  vi.spyOn(adapter, "start").mockImplementation(async (run, ...rest) => {
    const part = /part=(\w+)/.exec(run.prompt)![1]!;
    seen[part] = FILES.filter((f) => existsSync(join(run.workdir, `${f}.txt`)));
    if (part !== "none") writeFileSync(join(run.workdir, `${part}.txt`), `${part}\n`);
    return start(run, ...rest);
  });
}
afterEach(async () => {
  // The legacy path commits after COMPLETED: let it finish before the repository is deleted.
  for (const t of rig.built.tasks.list()) if (t.state === "COMPLETED") await rig.built.orchestrator.waitForSettled(t.id);
  await rig.built.orchestrator.shutdown();
  await rig.close();
  vi.restoreAllMocks();
});

const git = (...args: string[]) => execFileSync("git", ["-C", rig.repo, ...args], { stdio: "pipe" }).toString().trim();
const parent = () => rig.built.tasks.create({ goal: "ship it", repoPath: rig.repo }).taskId;
async function part(parentId: string, name: string, dependsOn: string[] = [], onDependencyFailure?: string) {
  const res = await rig.built.app.inject({ method: "POST", url: `/api/tasks/${parentId}/subtasks`, headers: rig.auth(),
    payload: { goal: `part=${name}`, repoPath: rig.repo, ...(dependsOn.length ? { wait: { kind: "dependency", dependsOn, ...(onDependencyFailure ? { onDependencyFailure } : {}) } } : {}) } });
  expect(res.statusCode, res.body).toBe(201);
  return (res.json() as { taskId: string }).taskId;
}
const start = async (id: string) => {
  const res = await rig.built.app.inject({ method: "POST", url: `/api/tasks/${id}/start`, headers: rig.auth(), payload: {} });
  expect(res.statusCode, res.body).toBe(200);
};
const state = (id: string) => rig.built.tasks.get(id)!.state;
const until = (id: string, want: string) => eventually(() => expect(state(id)).toBe(want), { interval: 20 });
const events = (id: string, type: string) => rig.built.scheduler.events(id).filter((e) => e.type === type).map((e) => e.payload);

describe.each([false, true])("a dependent subtask's starting point (Harness=%s)", (harness) => {
  it("is the sibling's work, down a chain, and its diff holds only its own change", async () => {
    await boot(harness);
    const p = parent();
    const code = await part(p, "code"), tests = await part(p, "tests", [code]), docs = await part(p, "docs", [tests]);
    await start(code);
    await until(docs, "COMPLETED");
    expect(seen).toEqual({ code: [], tests: ["code"], docs: ["code", "tests"] });
    const row = rig.built.tasks.get(tests)!;
    expect(row.base_ref).toBe(git("rev-parse", `task/${code}`));
    expect(git("diff", "--name-only", row.base_ref!, `task/${tests}`)).toBe("tests.txt");
    expect(events(tests, "dependency.base")).toEqual([{ baseCommit: row.base_ref, from: code, missing: [] }]);
    expect(git("status", "--porcelain")).toBe(""); // the owner's checkout is untouched
  });

  it("a sibling that changed nothing holds nobody, unless its job was to change files", async () => {
    await boot(harness);
    const p = parent();
    const research = await part(p, "none"), code = await part(p, "code", [research]);
    await start(research);
    await until(code, "COMPLETED"); // an ordinary subtask may only read
    expect(events(code, "dependency.base")).toMatchObject([{ from: research }]);
  });

  it("two parts waiting on one sibling both start from it", async () => {
    await boot(harness);
    const p = parent();
    const code = await part(p, "code"), tests = await part(p, "tests", [code]), docs = await part(p, "docs", [code]);
    await start(code);
    await Promise.all([until(tests, "COMPLETED"), until(docs, "COMPLETED")]);
    expect(seen).toMatchObject({ tests: ["code"], docs: ["code"] });
  });

  it("falls back to the branch when the sibling's worktree is gone, and parks when that is gone too", async () => {
    await boot(harness);
    const p = parent();
    const code = await part(p, "code");
    await start(code);
    await until(code, "COMPLETED");
    await eventually(() => expect(git("ls-tree", "--name-only", `task/${code}`)).toContain("code.txt"));
    const row = rig.built.tasks.get(code)!;
    git("worktree", "remove", "--force", row.worktree_path!);
    const tests = await part(p, "tests", [code]);
    await rig.built.scheduler.runNow(tests);
    await until(tests, "COMPLETED");
    expect(seen.tests).toEqual(["code"]);

    git("branch", "-D", `task/${code}`);
    const docs = await part(p, "docs", [code]);
    await rig.built.scheduler.runNow(docs);
    await until(docs, "WAITING_INPUT");
    expect(rig.built.tasks.get(docs)!.pause_kind).toBe("harness_error");
    expect(seen.docs).toBeUndefined(); // never started from HEAD
    expect(JSON.stringify(events(docs, "dispatch.aborted"))).toContain("sibling_base_unavailable");
  });

  it("parks when two finished siblings have diverged, and can run once it waits on one of them", async () => {
    await boot(harness);
    const p = parent();
    const code = await part(p, "code"), other = await part(p, "other");
    const docs = await part(p, "docs", [code, other]);
    await start(code);
    await start(other);
    await until(docs, "WAITING_INPUT");
    expect(JSON.stringify(events(docs, "dispatch.aborted"))).toContain("diverged");
    expect(seen.docs).toBeUndefined();

    rig.built.scheduler.attach(docs, { kind: "dependency", dependsOn: [code] });
    await rig.built.scheduler.runNow(docs);
    await until(docs, "COMPLETED");
    expect(seen.docs).toEqual(["code"]);
  });

  it("an operator's run-now past an unfinished sibling still starts, and the record names what is missing", async () => {
    await boot(harness);
    const p = parent();
    const code = await part(p, "code"), tests = await part(p, "tests", [code]);
    await rig.built.scheduler.runNow(tests);
    await until(tests, "COMPLETED");
    expect(seen.tests).toEqual([]);
    expect(rig.built.tasks.get(tests)!.base_ref).toBe(git("rev-parse", "HEAD"));
    expect(events(tests, "dependency.base")).toEqual([{ missing: [code] }]);
  });

  it("a task that waits on nobody starts from origin's current commit", async () => {
    await boot(harness);
    const old = git("rev-parse", "HEAD"), origin = join(rig.repo, ".git", "origin.git");
    execFileSync("git", ["clone", "-q", "--bare", rig.repo, origin], { stdio: "pipe" });
    git("remote", "add", "origin", origin);
    git("commit", "-q", "--allow-empty", "-m", "newer");
    const current = git("rev-parse", "HEAD");
    git("push", "-q", "origin", "HEAD");
    git("update-ref", `refs/remotes/origin/${git("branch", "--show-current")}`, old); // as after an old clone
    git("reset", "-q", "--hard", old);

    const plain = rig.built.tasks.create({ goal: "part=code", repoPath: rig.repo }).taskId;
    expect(await rig.built.orchestrator.plannedBase(plain)).toBe(current);
    await start(plain);
    await until(plain, "COMPLETED");
    expect(rig.built.tasks.get(plain)!.base_ref).toBe(current);
    expect(git("rev-parse", "HEAD")).toBe(old); // the owner's checkout never moves
  });

  it("leaves a task that is not a subtask where it was: a dependency wait only orders it", async () => {
    await boot(harness);
    const code = rig.built.tasks.create({ goal: "part=code", repoPath: rig.repo }).taskId;
    const later = rig.built.tasks.create({ goal: "part=tests", repoPath: rig.repo }).taskId;
    rig.built.scheduler.attach(later, { kind: "dependency", dependsOn: [code] });
    await start(code);
    await until(later, "COMPLETED");
    expect(seen.tests).toEqual([]);
    expect(events(later, "dependency.base")).toEqual([]);
  });
});
