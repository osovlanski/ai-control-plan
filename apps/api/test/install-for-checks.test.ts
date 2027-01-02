import type * as Fs from "node:fs";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeAdapter } from "@agent-plane/adapters";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bootRig, type Rig } from "./helpers/composer-cockpit.js";
import { until } from "./helpers/wait.js";
import { WorkspaceAuthority } from "../src/modules/harness/workspace-authority.js";
import { reapInstalls, INSTALL_TIMEOUT } from "../src/modules/install-for-checks.js";
import { projectChecksOf } from "../src/modules/project-verification.js";

const space = vi.hoisted(() => ({ full: false }));
vi.mock("node:fs", async original => {
  const fs = await original<typeof Fs>();
  return { ...fs, statfsSync: (path: string) => space.full ? { bavail: 1, bsize: 4096 } : fs.statfsSync(path) };
});

const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
let rig: Rig;
let origin: string;
let url: string;
let log: string;
let release: string;
let started: string[];

async function boot(enabled = true, readOnly = false) {
  rig = await bootRig({ enabled: false, configure: c => {
    expect(c.execution.installForChecks).toBe(false);
    c.execution.installForChecks = enabled;
    if (readOnly) c.policy.approvalMode = "read-only";
  } });
  const { repo, root } = rig;
  origin = join(root, "origin");
  log = join(root, "commands");
  release = join(root, "release");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "user.email", "t@example.invalid");
  mkdirSync(join(repo, "packages/local"), { recursive: true });
  writeFileSync(join(repo, "packages/local/package.json"), '{"name":"local","version":"1.0.0"}');
  writeFileSync(join(repo, "packages/local/index.js"), "module.exports = 42");
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "demo", dependencies: { local: "workspace:*" }, scripts: { test: "node test.cjs" } }));
  writeFileSync(join(repo, ".gitignore"), "node_modules/\n");
  writeFileSync(join(repo, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
  writeFileSync(join(repo, "pnpm-lock.yaml"), `lockfileVersion: '9.0'
settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false
importers:
  .:
    dependencies:
      local:
        specifier: workspace:*
        version: link:packages/local
  packages/local: {}
`);
  writeFileSync(join(repo, "test.cjs"), `
    const fs = require("node:fs"), assert = require("node:assert");
    assert.strictEqual(require("local"), 42);
    assert(!process.env.FAKE_SECRET && process.env.HOME !== process.cwd());
    fs.writeFileSync(process.env.HOME + "/.test-home", "outside");
    fs.writeFileSync("test-output", "not part of the agent's work");
    const name = fs.existsSync("src/change") ? fs.readFileSync("src/change", "utf8") : "clean";
    const log = step => fs.appendFileSync(${JSON.stringify(log)}, name + " " + step + "\\n");
    log("start");
    const timer = setInterval(() => {
      if (name === "one" && !fs.existsSync(${JSON.stringify(release)})) return;
      clearInterval(timer);
      log("end");
      assert.notStrictEqual(name, "broken");
    }, 20);`);
  git(repo, "add", "."); git(repo, "commit", "-qm", "local workspace");
  git(root, "clone", "-q", repo, origin);
  git(repo, "remote", "add", "origin", origin);
  git(repo, "fetch", "origin");
  started = [];
  const start = FakeAdapter.prototype.start;
  vi.spyOn(FakeAdapter.prototype, "start").mockImplementation(function (this: FakeAdapter, ...args) {
    const path = args[0].workdir;
    const name = started.shift()!;
    if (name === "autopilot") rig.built.autopilot.owns = () => true;
    if (name === ".npmrc" || name === "pnpm-lock.yaml" || name === "package.json")
      writeFileSync(join(path, name), name === ".npmrc" ? "ignore-scripts=true" : readFileSync(join(path, name), "utf8") + " ");
    if (name !== "unchanged") {
      mkdirSync(join(path, "src"), { recursive: true });
      writeFileSync(join(path, "src/change"), name);
    }
    return start.apply(this, args);
  });
  vi.stubEnv("FAKE_SECRET", "FAKE-package-secret-not-real");
  url = await rig.built.app.listen({ host: "127.0.0.1", port: 0 });
}
afterEach(async () => {
  space.full = false;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (release && existsSync(rig.root)) writeFileSync(release, "");
  await rig.built.orchestrator.shutdown();
  await rig.close();
});
async function start(name: string) {
  const post = async (path: string, data: object) => {
    const res = await fetch(url + "/api/tasks" + path, { method: "POST", headers: { ...rig.auth(), "content-type": "application/json" }, body: JSON.stringify(data) });
    expect(res.status).toBeLessThan(300);
    return await res.json() as { taskId: string; runId: string };
  };
  const { taskId } = await post("", { goal: "Change src/change to " + name, repoPath: rig.repo });
  started.push(name);
  const { runId } = await post("/" + taskId + "/start", { assistantId: "fake-claude" });
  const events = (note: string) => rig.db.prepare("SELECT payload FROM events WHERE run_id=? AND json_extract(payload,'$.note')=?").pluck().all(runId, note) as string[];
  return {
    taskId, events,
    async end() {
      await rig.built.orchestrator.waitForSettled(taskId);
      const path = rig.built.tasks.get(taskId)!.worktree_path!;
      expect(existsSync(join(path, "node_modules"))).toBe(false);
      expect(existsSync(join(path, "packages/local/node_modules"))).toBe(false);
      expect(git(path, "ls-tree", "-r", "--name-only", "HEAD")).not.toMatch(/node_modules|test-output|test-home/);
      const evaluation = rig.db.prepare("SELECT evaluation FROM verification_runs WHERE session_id=?").pluck().get(runId) as string;
      return JSON.parse(evaluation).checks;
    },
  };
}

describe("install for checks through the API", () => {
  it.each([false, true])("a fresh worktree with a real local package, opt-in %s", async enabled => {
    await boot(enabled);
    const mission = await start("broken");
    expect(await mission.end()).toMatchObject([{ status: enabled ? "failed" : "blocked", required: true }]);
    expect(existsSync(log)).toBe(enabled);
    expect(mission.events("checks_install")).toHaveLength(enabled ? 1 : 0);
    if (enabled) {
      expect(JSON.parse(mission.events("checks_install")[0]!)).toMatchObject({ commit: git(origin, "rev-parse", "HEAD"), ok: true, durationMs: expect.any(Number) });
      expect(readdirSync(join(rig.config.dir, "check-installs"))).toEqual([]);
    }
  });

  it.each([false, true])("owns one turn from install through checks and asks main again (moved=%s)", async moved => {
    await boot();
    const first = await start("one");
    await until(() => existsSync(log) || first.events("checks_install").some(e => !JSON.parse(e).ok), "first project command");
    expect(readFileSync(log, "utf8")).toBe("one start\n");
    const second = await start("two");
    await until(() => !!second.events("checks_waiting").length, "second in line");
    expect(second.events("checks_install")).toHaveLength(0);
    expect(readFileSync(log, "utf8")).toBe("one start\n");
    if (moved) {
      writeFileSync(join(origin, "package.json"), "{}");
      git(origin, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qam", "move main");
    }
    writeFileSync(release, "");
    expect(await first.end()).toMatchObject([{ status: "passed" }]);
    const result = await second.end();
    expect(second.events("checks_running")).toHaveLength(1);
    if (moved) {
      expect(result).toMatchObject([{ status: "blocked", required: true, summary: expect.stringContaining("package.json") }]);
      expect(second.events("checks_install")).toHaveLength(0);
      expect(readFileSync(log, "utf8")).toBe("one start\none end\n");
    } else {
      expect(result).toMatchObject([{ status: "passed" }]);
      expect(readFileSync(log, "utf8")).toBe("one start\none end\ntwo start\ntwo end\n");
      expect(projectChecksOf(rig.db, rig.repo)?.held).toBeUndefined();
    }
  });

  it("does not install after read-only work", async () => {
    await boot(true, true);
    const mission = await start("read");
    expect(await mission.end()).toMatchObject([{ status: "blocked" }]);
    expect(mission.events("checks_install")).toEqual([]);
  });
});

describe("refusals and cleanup", () => {
  it.each(["package.json", "pnpm-lock.yaml", ".npmrc", "origin", "autopilot", "unchanged"])("never installs for %s", async name => {
    await boot();
    if (name === "origin") git(rig.repo, "remote", "set-url", "origin", join(rig.root, "missing"));
    const mission = await start(name);
    const reason = name === "autopilot" ? "dependencies not installed" : name === "unchanged" ? "changed nothing" : name;
    expect(await mission.end()).toMatchObject([{ status: name === "unchanged" ? "skipped" : "blocked", summary: expect.stringContaining(reason) }]);
    expect(mission.events("checks_install")).toEqual([]);
    expect(existsSync(log)).toBe(false);
  });

  it("blocks before pnpm if less than 2 GB is free", async () => {
    await boot();
    space.full = true;
    const pnpm = vi.spyOn(WorkspaceAuthority.prototype, "pnpmStore");
    const mission = await start("two");
    expect(await mission.end()).toMatchObject([{ status: "blocked", summary: expect.stringContaining("2 GB") }]);
    expect(pnpm).not.toHaveBeenCalled();
  });

  it.each(["failed", "timed out", "dirty"])("blocks a project check after an unsafe install (%s)", async fault => {
    await boot();
    const commands = vi.spyOn(WorkspaceAuthority.prototype, "runCommand").mockImplementation(async spec => {
      mkdirSync(join(spec.worktreePath, "node_modules"));
      if (fault === "dirty") writeFileSync(join(spec.worktreePath, "unexpected"), "not in the saved work");
      return { exitCode: fault === "failed" ? 1 : 0, timedOut: fault === "timed out", stdout: "", stderr: "", truncated: false };
    });
    const mission = await start("two");
    const why = fault === "dirty" ? "install changed" : fault === "failed" ? "install failed" : INSTALL_TIMEOUT;
    expect(await mission.end()).toMatchObject([{ status: "blocked", summary: expect.stringContaining(why) }]);
    expect(commands).toHaveBeenCalledTimes(1);
    expect(commands.mock.calls[0]![0].timeoutMs).toBe(600_000);
    expect(projectChecksOf(rig.db, rig.repo)?.held).toBe("checks-blocked-last-time");
    expect(git(rig.built.tasks.get(mission.taskId)!.worktree_path!, "ls-tree", "HEAD", "unexpected")).toBe("");
  });

  it("stops a live install, filters its environment and cleans only the owned tree", async () => {
    await boot();
    const bin = join(rig.root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "pnpm"), `#!/bin/sh
if [ "$1" = store ]; then echo "${rig.root}/store"; exit 0; fi
test "$CI" = true && test "$npm_config_store_dir" = "${rig.root}/store" && test "$HOME" != "$PWD" && test -z "$FAKE_SECRET" || exit 4
mkdir -p node_modules packages/local/node_modules
touch "${log}"
exec sleep 60
`, { mode: 0o700 });
    vi.stubEnv("PATH", bin + ":" + process.env.PATH);
    const mission = await start("two");
    await until(() => existsSync(log), "install started");
    await rig.built.orchestrator.cancelTask(mission.taskId);
    await rig.built.orchestrator.waitForSettled(mission.taskId);
    const path = rig.built.tasks.get(mission.taskId)!.worktree_path!;
    expect(existsSync(join(path, "node_modules"))).toBe(false);
    expect(existsSync(join(path, "packages/local/node_modules"))).toBe(false);
    expect(readdirSync(join(rig.config.dir, "check-installs"))).toEqual([]);
  });

  it("qualifies an untouched local main with the same install and verifier and removes the copy", async () => {
    await boot(false);
    const before = git(rig.repo, "worktree", "list");
    const output = execFileSync(process.execPath, ["--import", "tsx", "src/bin/check-clean-main.ts", rig.repo], { encoding: "utf8" });
    expect(output).toMatch(/Install [a-f0-9]+ \d+ ms PASS\nproject test \d+ ms PASS/);
    expect(git(rig.repo, "worktree", "list")).toBe(before);
    expect(existsSync(join(rig.repo, "node_modules"))).toBe(false);
  });
});

it("reaps only the recorded worktree after a process dies in the middle of an install", async () => {
  await boot();
  const dir = rig.config.dir;
  const root = join(dir, "worktrees");
  const path = join(root, "interrupted");
  git(rig.repo, "worktree", "add", "--detach", path, "HEAD");
  const other = join(root, "unrelated/node_modules");
  mkdirSync(other, { recursive: true });
  const target = JSON.stringify({ repoPath: rig.repo, worktreePath: path });
  const code = `
    import { mkdirSync, symlinkSync } from "node:fs";
    import { join } from "node:path";
    import { WorkspaceAuthority } from "./src/modules/harness/workspace-authority.ts";
    import { CheckInstall } from "./src/modules/install-for-checks.ts";
    const target = ${target};
    const authority = new WorkspaceAuthority({ repoAllowlist: [target.repoPath], worktreeRoot: ${JSON.stringify(root)} });
    WorkspaceAuthority.prototype.runCommand = async () => {
      mkdirSync(join(target.worktreePath, "node_modules"));
      mkdirSync(join(target.worktreePath, "packages/local/node_modules"));
      symlinkSync(${JSON.stringify(join(root, "unrelated"))}, join(target.worktreePath, "outside"));
      process.exit(42);
    };
    const turn = new CheckInstall(authority, { dir: ${JSON.stringify(dir)} });
    await turn.start(target, "${git(rig.repo, "rev-parse", "HEAD")}", new AbortController().signal, () => 3600000, () => {});
  `;
  expect(() => execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code])).toThrow();
  expect(existsSync(join(path, "node_modules"))).toBe(true);
  reapInstalls(new WorkspaceAuthority({ repoAllowlist: [rig.repo], worktreeRoot: root }), dir);
  expect(existsSync(join(path, "node_modules"))).toBe(false);
  expect(existsSync(join(path, "packages/local/node_modules"))).toBe(false);
  expect(existsSync(other)).toBe(true);
});
