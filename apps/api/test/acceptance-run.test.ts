/**
 * P0-4 (docs/agentic-os-auto-copilot-plan.md §C.2.7): acceptance runs on a real git repository
 * and a real SQLite database, with a local executor standing in for the agent wrapper.
 *
 * G10 (empty plan, missing acceptance, FAIL, PASS with the checkpoint SHA, crash mid-command
 * replay-safe → new run_no on a new snapshot, a writer touching the task worktree during the run),
 * G25 (stop now during acceptance; acceptance that would cross the close: not started, or cut at
 * the deadline) and G28 (crash in a command that is not replay-safe → blocked with the unknown
 * effect listed; a command that modifies the snapshot and restores it → blocked).
 */
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, chownSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openDb, type Db } from "../src/db/index.js";
import {
  AcceptanceRunner, agentAcceptanceExecutor, parseBacklogAcceptance, type AcceptanceExecutor, type AcceptanceDeps,
  pnpmStorePrefetch, workspaceBinTargets,
} from "../src/modules/acceptance-run.js";
import { readAdmission, recordAdmission } from "../src/db/workspace-admission.js";
import { TaskAdmission } from "../src/modules/task-admission.js";
import { criteriaAtSha, criteriaShas } from "../src/modules/acceptance-criteria.js";

const g = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
const iso = (ms: number) => new Date(ms).toISOString();

/** Runs as the test's own user, with the network it has: TEST-ONLY, hence `allowOnlineExecutor`. */
function localExecutor(opts: { hang?: boolean } = {}): AcceptanceExecutor & { seen: string[] } {
  const seen: string[] = [];
  return {
    offline: false,
    seen,
    stop: async () => {},
    exec: (req, signal) => {
      seen.push(req.cwd);
      // A hung command: only an abort (the poll, once the "dead" plane's database is closed) ends it.
      if (opts.hang) return new Promise((resolve) => signal.addEventListener("abort", () => resolve({ exitCode: null, signal: "SIGKILL", output: "" }), { once: true }));
      return new Promise((resolve) => {
        const child = spawn("/bin/sh", ["-c", req.command], { cwd: req.cwd, stdio: ["ignore", "pipe", "pipe"], detached: true });
        let out = "";
        child.stdout.on("data", (b: Buffer) => { out += b.toString(); });
        child.stderr.on("data", (b: Buffer) => { out += b.toString(); });
        // The whole process group, like stopping the scope.
        signal.addEventListener("abort", () => { try { process.kill(-child.pid!, "SIGKILL"); } catch { /* gone */ } }, { once: true });
        child.on("close", (code, sig) => resolve({ exitCode: code, signal: sig, output: out }));
      });
    },
  };
}

interface World { root: string; repo: string; worktree: string; db: Db; reservationSha: string; attemptId: string; taskId: string }
let world: World | undefined;
const dbs: Db[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
  if (world) {
    try { execFileSync("chmod", ["-R", "u+w", world.root]); } catch { /* ignore */ }
    rmSync(world.root, { recursive: true, force: true });
  }
  world = undefined;
});

let n = 0;
/**
 * A repo whose `origin/main` carries the backlog, a reservation commit on top of it, a task
 * worktree with the agent's change, and an attempt `settled` inside an open window.
 */
function setup(acceptanceYaml: string | null, opts: { windowMs?: number; budgetMs?: number; worktreeChange?: (wt: string) => void; reservationSha?: string } = {}): World {
  const root = mkdtempSync(join(tmpdir(), "acc-"));
  const repo = join(root, "repo");
  mkdirSync(join(repo, "docs/progress"), { recursive: true });
  g(root, "init", "-q", "-b", "main", repo);
  g(repo, "config", "user.name", "Test"); g(repo, "config", "user.email", "test@example.invalid"); g(repo, "config", "commit.gpgsign", "false");
  writeFileSync(join(repo, "README.md"), "hello\n");
  writeFileSync(join(repo, "check.sh"), "#!/bin/sh\ngrep -q feature src.txt\n");
  chmodSync(join(repo, "check.sh"), 0o755);
  writeFileSync(join(repo, "src.txt"), "base\n");
  const items = acceptanceYaml === null ? "  - id: item-1\n    lane: oci-loop\n" : `  - id: item-1\n    lane: oci-loop\n    acceptance:\n${acceptanceYaml}`;
  writeFileSync(join(repo, "docs/progress/backlog.yaml"), `version: 1\nitems:\n${items}`);
  g(repo, "add", "-A"); g(repo, "commit", "-q", "-m", "base");
  g(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
  g(repo, "commit", "-q", "--allow-empty", "-m", "aos-reservation item=item-1 lane=oci-loop reservation=r1");
  const reservationSha = opts.reservationSha ?? g(repo, "rev-parse", "HEAD");
  const worktree = join(root, "worktrees", "task-1");
  mkdirSync(join(root, "worktrees"), { recursive: true });
  g(repo, "worktree", "add", "-q", "-b", "os/item-1", worktree, g(repo, "rev-parse", "HEAD"));
  (opts.worktreeChange ?? ((wt) => writeFileSync(join(wt, "src.txt"), "base\nfeature\n")))(worktree);

  const db = openDb(join(root, "plane.db"));
  dbs.push(db);
  const now = Date.now();
  const taskId = `task_${++n}`;
  db.prepare("INSERT INTO tasks(id, goal, state, repo_path, envelope, created_at, updated_at, worktree_path) VALUES(?,?,?,?,?,?,?,?)")
    .run(taskId, "ship", "COMPLETED", repo, "{}", iso(now), iso(now), worktree);
  const attemptId = `apa_${n}`;
  db.prepare(`INSERT INTO autopilot_attempts(id, item_id, attempt_no, reservation_id, reservation_sha, task_id, state, runtime_budget_ms, created_at, updated_at)
    VALUES(?,?,?,?,?,?,'settled',?,?,?)`).run(attemptId, "item-1", 1, `r${n}`, reservationSha, taskId, opts.budgetMs ?? 90 * 60_000, iso(now), iso(now));
  db.prepare("INSERT INTO autopilot_windows(id, opens_at, closes_at, max_items, created_by, created_at) VALUES(?,?,?,?,?,?)")
    .run("apw_1", iso(now - 60_000), iso(now + (opts.windowMs ?? 8 * 3_600_000)), 3, "op_test", iso(now));
  db.prepare("UPDATE autopilot_state SET status = 'running', stop_reason = NULL WHERE id = 1").run();
  world = { root, repo, worktree, db, reservationSha, attemptId, taskId };
  return world;
}

function runner(w: World, executor: AcceptanceExecutor = localExecutor(), extra: Partial<AcceptanceDeps> = {}): AcceptanceRunner {
  return new AcceptanceRunner({
    db: w.db, bounds: { minSliceMs: 1_000, graceMs: 500 }, executor, backlog: { repoPath: w.repo },
    snapshotsRoot: join(w.root, "worktrees", "acceptance"), pollMs: 50, allowOnlineExecutor: true, ...extra,
  });
}
const attemptState = (w: World) => (w.db.prepare("SELECT state, reason FROM autopilot_attempts WHERE id = ?").get(w.attemptId) as { state: string; reason: string | null });
const cmds = (...c: Array<[string, boolean]>) => `      commands:\n${c.map(([run, safe]) => `        - run: ${JSON.stringify(run)}\n          replaySafe: ${safe}\n`).join("")}      writable: [dist, {file: status.json}, {file: docs/progress/state.json}]\n`;

describe("acceptance spec (trusted source)", () => {
  it("validates the backlog entry and refuses unsafe writable paths", () => {
    const y = (acc: string) => `items:\n  - id: a\n    acceptance:\n${acc}`;
    expect(parseBacklogAcceptance(y("      commands: []\n"), "a")).toEqual({ problem: "item a has an empty acceptance command list" });
    expect(parseBacklogAcceptance("items:\n  - id: a\n", "a")).toEqual({ problem: "item a has no acceptance" });
    expect(parseBacklogAcceptance(y("      commands:\n        - run: x\n"), "b")).toEqual({ problem: "item b is not in the backlog" });
    expect(parseBacklogAcceptance(y("      commands:\n        - run: x\n          replaySafe: yes-please\n"), "a")).toHaveProperty("problem");
    for (const bad of ["../x", "/etc", ".git/hooks", "a/../../b"]) {
      expect(parseBacklogAcceptance(y(`      commands:\n        - run: x\n      writable: [${JSON.stringify(bad)}]\n`), "a")).toHaveProperty("problem");
    }
    // replaySafe defaults to false.
    expect(parseBacklogAcceptance(y("      commands:\n        - run: x\n      writable: [dist/]\n"), "a"))
      .toEqual({ spec: { commands: [{ run: "x", replaySafe: false }], writable: ["dist"], writableFiles: [] } });
    expect(parseBacklogAcceptance(y("      commands:\n        - run: x\n      writable: [node_modules, {file: status.json}]\n"), "a"))
      .toEqual({ spec: { commands: [{ run: "x", replaySafe: false }], writable: ["node_modules"], writableFiles: ["status.json"] } });
    expect(parseBacklogAcceptance(y("      commands:\n        - run: x\n      writable: [{file: ../x}]\n"), "a")).toHaveProperty("problem");
  });

  it("ver-02: a command may carry criterion text; it is trimmed, kept with the command, and validated", () => {
    const y = (extra: string) => `items:\n  - id: a\n    acceptance:\n      commands:\n        - run: x\n${extra}      writable: [dist]\n`;
    expect(parseBacklogAcceptance(y("          criterion: \"  greeting file exists \"\n"), "a"))
      .toEqual({ spec: { commands: [{ run: "x", replaySafe: false, criterion: "greeting file exists" }], writable: ["dist"], writableFiles: [] } });
    expect(parseBacklogAcceptance(y("          criterion: \"\"\n"), "a")).toHaveProperty("problem");
    expect(parseBacklogAcceptance(y("          criterion: 7\n"), "a")).toHaveProperty("problem");
    expect(parseBacklogAcceptance(y(`          criterion: "${"x".repeat(501)}"\n`), "a")).toHaveProperty("problem");
  });

  it("refuses an executor that does not declare itself offline", () => {
    const w = setup(cmds(["true", true]));
    expect(() => new AcceptanceRunner({ db: w.db, bounds: { minSliceMs: 1, graceMs: 0 }, executor: localExecutor(), backlog: { repoPath: w.repo }, snapshotsRoot: w.root }))
      .toThrow(/offline executor/);
  });
});

describe("G10 acceptance outcomes", () => {
  it("empty plan and missing acceptance are blocked, never passed", async () => {
    const w = setup("      commands: []\n");
    const out = await runner(w).accept(w.attemptId);
    expect(out.started && out.run.state).toBe("blocked");
    expect(attemptState(w)).toEqual({ state: "blocked", reason: "acceptance: item item-1 has an empty acceptance command list" });

    const w2 = setup(null);
    const out2 = await runner(w2).accept(w2.attemptId);
    expect(out2.started && out2.run.state).toBe("blocked");
    expect(attemptState(w2).reason).toBe("acceptance: item item-1 has no acceptance");
  });

  it("ver-02: three criteria, one passes, one fails, one never reached: verified, failed, unverified at the run's SHA", async () => {
    const acc = "      commands:\n" +
      "        - { run: \"./check.sh\", replaySafe: true, criterion: \"src.txt names the feature\" }\n" +
      "        - { run: \"exit 3\", replaySafe: true, criterion: \"the second gate passes\" }\n" +
      "        - { run: \"true\", replaySafe: true, criterion: \"the third gate passes\" }\n" +
      "      writable: [dist]\n";
    const w = setup(acc);
    const out = await runner(w).accept(w.attemptId);
    if (!out.started) throw new Error(out.reason);
    expect(out.run.state).toBe("failed");
    expect(out.run.commands.map((c) => c.criterion)).toEqual(["src.txt names the feature", "the second gate passes", "the third gate passes"]);
    const at = criteriaAtSha(w.db, "item-1", out.run.sha!.slice(0, 12));
    if (at.kind !== "ok") throw new Error(at.kind);
    expect(at.value.sha).toBe(out.run.sha);
    expect(at.value.criteria.map((c) => [c.criterion, c.status])).toEqual([
      ["src.txt names the feature", "verified"], ["the second gate passes", "failed"], ["the third gate passes", "unverified"],
    ]);
    expect(at.value.criteria[2]!.reason).toBe("not reached in this run");
    expect(at.value.counts).toEqual({ verified: 1, failed: 1, unverified: 1 });
    expect(criteriaShas(w.db, "item-1")).toEqual([expect.objectContaining({ sha: out.run.sha, counts: { verified: 1, failed: 1, unverified: 1 } })]);
  });

  it("a failing command fails the attempt", async () => {
    const w = setup(cmds(["./check.sh", true], ["exit 3", true]));
    const out = await runner(w).accept(w.attemptId);
    if (!out.started) throw new Error(out.reason);
    expect(out.run.state).toBe("failed");
    expect(out.run.commands.map((c) => c.status)).toEqual(["passed", "failed"]);
    expect(attemptState(w)).toEqual({ state: "failed", reason: "acceptance failed: command 2 exited 3: exit 3" });
  });

  it("the plane prefetches dependencies into the snapshot before the commands run; a failed prefetch blocks the run (G15: pnpm install --offline had no store)", async () => {
    const w = setup(cmds(["./check.sh", true]));
    const seen: string[] = [];
    const ok = await runner(w, localExecutor(), { prefetch: async (snap) => { seen.push(snap); expect(existsSync(join(snap, "check.sh"))).toBe(true); } }).accept(w.attemptId);
    if (!ok.started) throw new Error(ok.reason);
    expect(ok.run.state).toBe("passed");
    expect(seen).toEqual([ok.run.snapshotPath]);

    const w2 = setup(cmds(["./check.sh", true]));
    const ex = localExecutor();
    const bad = await runner(w2, ex, { prefetch: async () => { throw new Error("pnpm fetch exited 1: ERR_PNPM_FETCH_404"); } }).accept(w2.attemptId);
    if (!bad.started) throw new Error(bad.reason);
    expect(bad.run.state).toBe("blocked");
    expect(bad.run.reason).toMatch(/acceptance could not run: pnpm fetch exited 1/);
    expect(ex.seen).toEqual([]); // no command ran
  });

  it("PASS binds the checkpoint SHA; the snapshot is fresh, read-only and removed; the writer's worktree is not consulted", async () => {
    const w = setup(cmds(
      ["./check.sh", true],
      ["stat -c '%a' README.md check.sh . dist && mkdir -p dist && echo built > dist/out.txt", true],
      // The agent keeps writing into its task worktree while acceptance runs: no effect on the snapshot.
      ["sleep 0.4 && grep -q feature src.txt", true],
      // A file that does not exist yet, in a read-only directory: absent until the command writes it.
      ["test ! -e status.json && echo '{}' > status.json && cat status.json && echo '{}' > docs/progress/state.json", true],
    ));
    const exec = localExecutor();
    const r = runner(w, exec);
    const pending = r.accept(w.attemptId);
    await new Promise((res) => setTimeout(res, 150));
    writeFileSync(join(w.worktree, "src.txt"), "rewritten during acceptance\n");
    const out = await pending;
    if (!out.started) throw new Error(out.reason);
    expect(out.run.state).toBe("passed");
    expect(out.attemptState).toBe("accepted");
    const head = g(w.worktree, "rev-parse", "HEAD");
    expect(out.run.sha).toBe(head);
    expect(r.verifiedSha(w.attemptId)).toBe(head);
    expect(g(w.repo, "show", `${head}:src.txt`)).toBe("base\nfeature");
    g(w.repo, "merge-base", "--is-ancestor", w.reservationSha, head); // throws if not
    expect(out.run.commands[1]!.outputTail!.trim().split("\n")).toEqual(["440", "550", "2550", "2770"]);
    expect(out.run.treeBefore).toBe(out.run.treeAfter);
    expect(out.run.sourceSha).toBe(g(w.repo, "rev-parse", "origin/main"));
    expect(exec.seen.every((c) => c === out.run.snapshotPath)).toBe(true);
    expect(existsSync(out.run.snapshotPath!)).toBe(false);
    expect(g(w.repo, "worktree", "list")).not.toContain("acceptance");
    // Acceptance time is charged to the attempt (invariant 4).
    expect(w.db.prepare("SELECT session_id FROM autopilot_runtime WHERE attempt_id = ?").all(w.attemptId)).toEqual([{ session_id: `acceptance:${out.run.id}` }]);
  });

  it("commands come from origin/main, never from the worktree's own backlog", async () => {
    const w = setup(cmds(["exit 1", true]), {
      worktreeChange: (wt) => {
        writeFileSync(join(wt, "src.txt"), "feature\n");
        writeFileSync(join(wt, "docs/progress/backlog.yaml"), "version: 1\nitems:\n  - id: item-1\n    acceptance:\n      commands:\n        - run: \"true\"\n          replaySafe: true\n");
      },
    });
    const out = await runner(w).accept(w.attemptId);
    expect(out.started && out.run.state).toBe("failed");
  });

  it("opens node_modules for every workspace package, including one the backlog never named", async () => {
    const w = setup(cmds(
      ["touch node_modules/a apps/web/node_modules/a packages/newpkg/node_modules/a", true],
    ), {
      worktreeChange: (wt) => {
        writeFileSync(join(wt, "src.txt"), "feature\n");
        writeFileSync(join(wt, "pnpm-workspace.yaml"), "packages:\n  - apps/*\n  - packages/*\n  - '!packages/notpkg'\n");
        for (const d of ["apps/web", "packages/newpkg", "packages/notpkg"]) {
          mkdirSync(join(wt, d), { recursive: true });
          writeFileSync(join(wt, d, "package.json"), "{}\n");
        }
      },
    });
    const out = await runner(w).accept(w.attemptId);
    expect(out.started && out.run.state).toBe("passed");
    const rec = JSON.parse((w.db.prepare("SELECT writable_json FROM acceptance_runs").get() as { writable_json: string }).writable_json) as unknown[];
    expect(rec).toEqual(expect.arrayContaining(["node_modules", "apps/web/node_modules", "packages/newpkg/node_modules"]));
    expect(rec).not.toContain("packages/notpkg/node_modules");
  });

  it("a tracked symlink on a declared writable path is refused, never followed", async () => {
    const outside = mkdtempSync(join(tmpdir(), "acc-outside-"));
    chmodSync(outside, 0o755);
    try {
      const w = setup(cmds(["true", true]), {
        worktreeChange: (wt) => { writeFileSync(join(wt, "src.txt"), "feature\n"); symlinkSync(outside, join(wt, "dist")); },
      });
      const out = await runner(w).accept(w.attemptId);
      expect(out.started && out.run.state).toBe("blocked");
      expect(attemptState(w).state).toBe("blocked");
      expect(lstatSync(outside).mode & 0o7777).toBe(0o755);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("a symlinked ancestor of a writable file is refused", async () => {
    const outside = mkdtempSync(join(tmpdir(), "acc-outside-"));
    chmodSync(outside, 0o755);
    try {
      const w = setup(cmds(["true", true]), {
        worktreeChange: (wt) => {
          writeFileSync(join(wt, "src.txt"), "feature\n");
          rmSync(join(wt, "docs"), { recursive: true, force: true });
          symlinkSync(outside, join(wt, "docs"));
        },
      });
      const out = await runner(w).accept(w.attemptId);
      expect(out.started && out.run.state).toBe("blocked");
      expect(lstatSync(outside).mode & 0o7777).toBe(0o755);
      expect(existsSync(join(outside, "progress"))).toBe(false);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("a failed lineage check is blocked", async () => {
    const w = setup(cmds(["true", true]), { reservationSha: "f".repeat(40) });
    const out = await runner(w).accept(w.attemptId);
    expect(out.started && out.run.state).toBe("blocked");
    expect(attemptState(w).reason).toMatch(/^acceptance: lineage: reservation f{40} is not an ancestor/);
  });

  it("a crash mid-command, all replay-safe: crashed run, then a new run_no on a new snapshot", async () => {
    const w = setup(cmds(["./check.sh", true], ["sleep 1", true]));
    void runner(w, localExecutor({ hang: true })).accept(w.attemptId).catch(() => {});
    await waitFor(() => (w.db.prepare("SELECT state FROM acceptance_runs").get() as { state: string } | undefined)?.state === "running");
    // The plane dies here. A new process boots on the same database.
    const db2 = openDb(join(w.root, "plane.db"));
    dbs.push(db2);
    const booted = runner({ ...w, db: db2 });
    const [crashed] = await booted.reconcileOnBoot();
    expect(crashed!.state).toBe("crashed");
    expect(crashed!.unknownEffects).toBeUndefined();
    expect((db2.prepare("SELECT state FROM autopilot_attempts WHERE id = ?").get(w.attemptId) as { state: string }).state).toBe("accepting");
    expect(existsSync(crashed!.snapshotPath!)).toBe(false);
    // Second run: cheap commands now (the backlog is unchanged; the hanging executor is gone).
    const out = await runner({ ...w, db: db2 }, localExecutor()).accept(w.attemptId);
    if (!out.started) throw new Error(out.reason);
    expect(out.run.runNo).toBe(2);
    expect(out.run.snapshotPath).not.toBe(crashed!.snapshotPath);
    expect(out.run.sha).toBe(crashed!.sha);
  }, 15_000);
});

describe("G28 acceptance replay and tree hash", () => {
  it("a crash in a command that is not replay-safe blocks the attempt and lists the unknown effect", async () => {
    const w = setup(cmds(["./check.sh", true], ["./deploy-something", false]));
    void runner(w, localExecutor({ hang: true })).accept(w.attemptId).catch(() => {});
    await waitFor(() => (w.db.prepare("SELECT state FROM acceptance_runs").get() as { state: string } | undefined)?.state === "running");
    const db2 = openDb(join(w.root, "plane.db"));
    dbs.push(db2);
    const [crashed] = await runner({ ...w, db: db2 }).reconcileOnBoot();
    expect(crashed!.unknownEffects).toEqual(["interrupted: ./check.sh"]);
    const a = db2.prepare("SELECT state, reason FROM autopilot_attempts WHERE id = ?").get(w.attemptId) as { state: string; reason: string };
    expect(a.state).toBe("blocked");
    expect(a.reason).toContain("unknown effects");
    const again = await runner({ ...w, db: db2 }).accept(w.attemptId);
    expect(again.started).toBe(false);
  });

  it("a command that modifies a tracked file and restores it is caught by the tree hash", async () => {
    const w = setup(cmds(["chmod u+w README.md && cp README.md /tmp/acc-keep-$$ && echo x >> README.md && cat /tmp/acc-keep-$$ > README.md && rm /tmp/acc-keep-$$ && chmod 440 README.md", true]));
    const out = await runner(w).accept(w.attemptId);
    if (!out.started) throw new Error(out.reason);
    expect(out.run.commands[0]!.status).toBe("passed");
    expect(out.run.state).toBe("blocked");
    expect(out.run.treeDiff).toEqual(["README.md"]);
    expect(attemptState(w)).toEqual({ state: "blocked", reason: "acceptance: tracked tree changed" });
  });
});

describe("G25 stop and the window during acceptance", () => {
  it("stop now during acceptance: the run is blocked, the attempt cancelled", async () => {
    const w = setup(cmds(["sleep 5", true]));
    const pending = runner(w).accept(w.attemptId);
    await waitFor(() => (w.db.prepare("SELECT state FROM acceptance_runs").get() as { state: string } | undefined)?.state === "running");
    await new Promise((res) => setTimeout(res, 100));
    w.db.prepare("UPDATE autopilot_state SET status = 'stopped', stop_reason = 'operator' WHERE id = 1").run();
    const t = Date.now();
    const out = await pending;
    expect(Date.now() - t).toBeLessThan(2_000);
    expect(out.started && out.run.state).toBe("blocked");
    expect(out.started && out.run.commands[0]!.status).toBe("stopped");
    expect(attemptState(w).state).toBe("cancelled");
  });

  it("a stopped autopilot starts no acceptance", async () => {
    const w = setup(cmds(["true", true]));
    w.db.prepare("UPDATE autopilot_state SET status = 'stopped' WHERE id = 1").run();
    expect(await runner(w).accept(w.attemptId)).toEqual({ started: false, reason: "autopilot is stopped", attemptState: "settled" });
  });

  it("acceptance that would cross the close is not started: the attempt is suspended", async () => {
    const w = setup(cmds(["true", true]), { windowMs: 500 });
    const out = await runner(w).accept(w.attemptId);
    expect(out).toEqual({ started: false, reason: "window_closed", attemptState: "suspended" });
    expect(w.db.prepare("SELECT COUNT(*) AS n FROM acceptance_runs").get()).toEqual({ n: 0 });
  });

  it("cut at the window deadline: replay-safe → suspended, otherwise blocked", async () => {
    const w = setup(cmds(["sleep 10", true]), { windowMs: 2_500 });
    const out = await runner(w).accept(w.attemptId);
    expect(out.started && out.run.state).toBe("cut");
    expect(out.started && out.run.deadlineBound).toBe("window");
    expect(attemptState(w).state).toBe("suspended");

    const w2 = setup(cmds(["sleep 10", false]), { windowMs: 2_500 });
    const out2 = await runner(w2).accept(w2.attemptId);
    expect(out2.started && out2.run.state).toBe("cut");
    expect(attemptState(w2)).toEqual({ state: "blocked", reason: "acceptance cut during a command that is not replay-safe" });
  }, 15_000);

  it("cut at the budget deadline fails the attempt", async () => {
    const w = setup(cmds(["sleep 10", true]), { budgetMs: 1_500 });
    const out = await runner(w).accept(w.attemptId);
    expect(out.started && out.run.deadlineBound).toBe("budget");
    expect(attemptState(w)).toEqual({ state: "failed", reason: "budget_exhausted: acceptance cut at the deadline" });
  }, 15_000);
});

/** Agentic OS C2c-1: `peer` is the custodian, a second connection that moves the workspace at an exact point of a run. */
describe("the workspace admission hold", () => {
  let operations = 0;
  function admissionOf(w: World) {
    const peer = openDb(join(w.root, "plane.db")); dbs.push(peer);
    const move = (action: "close" | "settle" | "reopen") => recordAdmission(peer, { workspace: "personal", operation: `op-${++operations}`, actor: "operator", reason: "maintenance", action, expected: readAdmission(peer, "personal") });
    recordAdmission(peer, { workspace: "personal", operation: `op-${++operations}`, actor: "operator", reason: "fixture", action: "initialize", prior: "open", expected: null });
    move("reopen");
    const gate = new TaskAdmission(w.db, "personal");
    const ticket = gate.capture();
    const hold = () => { move("close"); move("settle"); };
    return { gate, hold, cycle: () => { hold(); move("reopen"); }, extra: { admission: { gate, ticketOf: () => ticket } } };
  }
  const once = (fn: () => void) => { let done = false; return () => { if (!done) { done = true; fn(); } }; };
  /** Moves the workspace when command number `at` starts (0 is the first). */
  function movingExecutor(at: number, change: () => void) {
    const real = localExecutor(); let i = 0; const ran: string[] = [];
    return { ran, executor: { ...real, exec: (req: Parameters<AcceptanceExecutor["exec"]>[0], signal: AbortSignal) => { ran.push(req.command); if (i++ === at) change(); return real.exec(req, signal); } } as AcceptanceExecutor };
  }
  const runsOf = (w: World) => (w.db.prepare("SELECT COUNT(*) AS n FROM acceptance_runs").get() as { n: number }).n;
  const races = ["hold", "cycle"] as const;

  it.each(races)("starts nothing and changes nothing after a %s", async (change) => {
    const w = setup(cmds(["true", true])); const a = admissionOf(w); a[change]();
    const head = g(w.worktree, "rev-parse", "HEAD");
    expect(await runner(w, localExecutor(), a.extra).accept(w.attemptId)).toEqual({ started: false, reason: "task admission blocked", attemptState: "settled" });
    expect(runsOf(w)).toBe(0);
    expect(g(w.worktree, "rev-parse", "HEAD")).toBe(head); // no checkpoint commit either
  });

  it("does not suspend or fail an attempt under a hold, whatever its window says", async () => {
    const w = setup(cmds(["true", true]), { windowMs: 500 }); const a = admissionOf(w); a.hold();
    await runner(w, localExecutor(), a.extra).accept(w.attemptId);
    expect(attemptState(w)).toEqual({ state: "settled", reason: null });
  });

  it.each(races)("writes no run when a %s lands after the checkpoint", async (change) => {
    const w = setup(cmds(["true", true])); const a = admissionOf(w);
    let reads = 0; const holds = a.gate.holds.bind(a.gate);
    a.gate.holds = (t) => { const answer = holds(t); if (++reads === 2) a[change](); return answer; }; // the check before the checkpoint passes, then the workspace moves
    const x = localExecutor();
    expect(await runner(w, x, a.extra).accept(w.attemptId)).toMatchObject({ started: false, reason: "task admission blocked", attemptState: "settled" });
    expect(runsOf(w)).toBe(0);
    expect(x.seen).toEqual([]);
  });

  it.each(races)("runs no command when a %s lands during the dependency fetch, and keeps the attempt for later", async (change) => {
    const w = setup(cmds(["true", false])); const a = admissionOf(w); const x = localExecutor();
    const out = await runner(w, x, { ...a.extra, prefetch: async () => { a[change](); } }).accept(w.attemptId);
    if (!out.started) throw new Error(out.reason);
    expect(x.seen).toEqual([]);
    expect(out.run).toMatchObject({ state: "cut", reason: expect.stringContaining("task admission blocked"), commands: [{ status: "pending" }] });
    expect(attemptState(w)).toEqual({ state: "suspended", reason: "admission_blocked: acceptance stopped; an operator continues it" });
    expect(existsSync(out.run.snapshotPath!)).toBe(false);
  });

  it.each(races)("fetches no dependency when a %s lands while the snapshot is made", async (change) => {
    const w = setup(cmds(["true", true])); const a = admissionOf(w); let fetched = 0; let reads = 0;
    const holds = a.gate.holds.bind(a.gate);
    a.gate.holds = (t) => { if (++reads === 3) queueMicrotask(a[change]); return holds(t); }; // the third proof commits the run; the workspace moves right after
    const out = await runner(w, localExecutor(), { ...a.extra, prefetch: async () => { fetched++; } }).accept(w.attemptId);
    expect(out.started && out.run.state).toBe("cut");
    expect(fetched).toBe(0);
  });

  it("does not start the agent's own preparing step either", async () => {
    const w = setup(cmds(["true", true]), { worktreeChange: (wt) => {
      writeFileSync(join(wt, "pnpm-workspace.yaml"), "packages:\n  - tool\n"); mkdirSync(join(wt, "tool"));
      writeFileSync(join(wt, "tool/package.json"), JSON.stringify({ name: "tool", bin: "cli.js" })); writeFileSync(join(wt, "tool/cli.js"), "x\n");
    } });
    const a = admissionOf(w); const open = localExecutor(); const held = localExecutor();
    await runner(w, held, { ...a.extra, prefetch: async () => { a.hold(); } }).accept(w.attemptId);
    expect(held.seen).toEqual([]);
    w.db.prepare("UPDATE autopilot_attempts SET state = 'settled' WHERE id = ?").run(w.attemptId);
    await runner(w, open).accept(w.attemptId); // the same tree without the gate does run it, before the one command
    expect(open.seen).toHaveLength(2);
  });

  it.each(races)("lets the running command finish after a %s, records it, and starts no next one", async (change) => {
    const w = setup(cmds(["echo first", true], ["echo second", false])); const a = admissionOf(w);
    const m = movingExecutor(0, a[change]);
    const r = runner(w, m.executor, a.extra);
    const out = await r.accept(w.attemptId);
    if (!out.started) throw new Error(out.reason);
    expect(m.ran).toEqual(["echo first"]);
    expect(out.run).toMatchObject({ state: "cut", commands: [{ status: "passed", exitCode: 0 }, { status: "pending" }] });
    expect(attemptState(w).state).toBe("suspended");
    // Nothing takes it up again by itself, in this process or after a restart.
    await r.reconcileOnBoot();
    expect(await r.accept(w.attemptId)).toMatchObject({ started: false, reason: "task admission blocked" });
    expect(m.ran).toEqual(["echo first"]);
  });

  it("blocks the attempt when a command that is not replay-safe had already run", async () => {
    const w = setup(cmds(["echo deploy", false], ["echo second", true])); const a = admissionOf(w);
    await runner(w, movingExecutor(0, a.hold).executor, a.extra).accept(w.attemptId);
    expect(attemptState(w)).toEqual({ state: "blocked", reason: "acceptance stopped by the admission hold after a command that is not replay-safe" });
  });

  it.each([["passes", "true", "passed", "accepted"], ["fails", "false", "failed", "failed"]] as const)("records the verdict when the last command %s after the close", async (_name, command, run, attempt) => {
    const w = setup(cmds([command, true])); const a = admissionOf(w);
    const out = await runner(w, movingExecutor(0, once(a.hold)).executor, a.extra).accept(w.attemptId);
    expect(out.started && out.run.state).toBe(run);
    expect(attemptState(w).state).toBe(attempt);
  });

  it.each(races)("does not replay a crashed run after a %s", async (change) => {
    const w = setup(cmds(["sleep 1", true])); const a = admissionOf(w);
    void runner(w, localExecutor({ hang: true }), a.extra).accept(w.attemptId).catch(() => {});
    await waitFor(() => (w.db.prepare("SELECT state FROM acceptance_runs").get() as { state: string } | undefined)?.state === "running");
    a[change]();
    const db2 = openDb(join(w.root, "plane.db")); dbs.push(db2);
    const x = localExecutor(); const booted = runner({ ...w, db: db2 }, x, a.extra);
    expect((await booted.reconcileOnBoot())[0]!.state).toBe("crashed");
    expect(await booted.accept(w.attemptId)).toMatchObject({ started: false, reason: "task admission blocked", attemptState: "accepting" });
    expect(x.seen).toEqual([]);
  }, 15_000);
});

describe("agent executor", () => {
  it("calls the root accept wrapper (its own sudoers line) with a bounded scope and a shell command", async () => {
    const root = mkdtempSync(join(tmpdir(), "acc-sudo-"));
    const fakeSudo = join(root, "sudo");
    writeFileSync(fakeSudo, `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a"; done\n`);
    chmodSync(fakeSudo, 0o755);
    const exec = agentAcceptanceExecutor({ sudo: fakeSudo, wrapper: "/usr/local/lib/aos/run-as-agent" });
    expect(exec.offline).toBe(true);
    const res = await exec.exec({ unit: "acc-abc-1", cwd: "/var/lib/aos/worktrees/acceptance/acr_1", command: "pnpm test", timeoutMs: 90_500 }, new AbortController().signal);
    expect(res.output.trim().split("\n")).toEqual([
      "-n", "--", "/usr/local/lib/aos/accept-as-agent",
      "run", "acc-abc-1", "91", "/var/lib/aos/worktrees/acceptance/acr_1", "--", "/bin/sh", "-c", "pnpm test",
    ]);
    await expect(exec.exec({ unit: "bad unit", cwd: "/", command: "x", timeoutMs: 1000 }, new AbortController().signal)).rejects.toThrow(/safe unit/);
    rmSync(root, { recursive: true, force: true });
  });

  it("the accept wrapper makes the namespace as root, then drops to aos-agent before the command", () => {
    const src = readFileSync(join(__dirname, "../../../setup/accept-as-agent"), "utf8");
    expect(src).toContain('[ "$(id -u)" = 0 ] ||');
    const chain = src.slice(src.indexOf("exec systemd-run --scope"));
    const order = ["-p RuntimeMaxSec=\"$secs\"", "/usr/bin/unshare --net --", "/usr/sbin/ip link set lo up || exit 70",
      "/usr/bin/setpriv --reuid=\"$AGENT\" --regid=\"$GROUP\" --init-groups --no-new-privs --inh-caps=-all --bounding-set=-all", "/usr/bin/env -i"];
    const at = order.map((s) => chain.indexOf(s));
    expect(at.every((i) => i > 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(chain).not.toContain("--user");
    const sudoers = readFileSync(join(__dirname, "../../../setup/sudoers.d/aos"), "utf8");
    expect(sudoers).toContain("ubuntu ALL=(root) NOPASSWD: /usr/local/lib/aos/accept-as-agent\n");
    // The agent wrapper itself is unchanged: no accept mode there.
    expect(readFileSync(join(__dirname, "../../../setup/run-as-agent"), "utf8")).not.toMatch(/accept\)|unshare/);
  });

  it("the agent session finds node and pnpm: run-as-agent puts the root-owned /opt/aos-tools/bin first (G15 seventh run)", () => {
    expect(readFileSync(join(__dirname, "../../../setup/run-as-agent"), "utf8"))
      .toMatch(/^export PATH=\/opt\/aos-tools\/bin:\/usr\/local\/bin:\/usr\/bin:\/bin$/m);
  });
});

async function waitFor(cond: () => boolean, ms = 5_000): Promise<void> {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) throw new Error("timed out waiting");
    await new Promise((res) => setTimeout(res, 20));
  }
}

describe("host setup for the acceptance toolchain", () => {
  const root = join(__dirname, "..", "..", "..");
  const read = (f: string) => readFileSync(join(root, f), "utf8");

  it("aos-setup installs the pnpm the repo pins, so pnpm never tries to switch versions offline", () => {
    const pinned = (JSON.parse(read("package.json")) as { packageManager: string }).packageManager;
    const version = /^PNPM_VERSION=(\S+)$/m.exec(read("setup/aos-setup"))?.[1];
    expect(`pnpm@${version}`).toBe(pinned);
  });

  it("the wrapper gives the agent the root-owned toolchain and the plane's store, and imports by copy", () => {
    const wrapper = read("setup/accept-as-agent");
    expect(wrapper).toContain("PATH=/opt/aos-tools/bin:");
    expect(wrapper).toContain('npm_config_store_dir="$STORE"');
    expect(wrapper).toContain("npm_config_package_import_method=copy");
    expect(wrapper).toContain("npm_config_manage_package_manager_versions=false");
    expect(read("setup/aos-setup")).toContain("/var/lib/aos/pnpm-store");
  });
});

describe("pnpmStorePrefetch (G15 eighth run)", () => {
  it("leaves no node_modules behind: pnpm fetch's virtual store is owned by the plane user and would break the agent's offline install", async () => {
    const root = mkdtempSync(join(tmpdir(), "prefetch-"));
    const bin = join(root, "bin");
    const snapshot = join(root, "snap");
    mkdirSync(bin); mkdirSync(snapshot);
    // A stand-in pnpm that behaves like `pnpm fetch`: it builds node_modules/.pnpm in the cwd.
    writeFileSync(join(bin, "pnpm"), "#!/bin/sh\nmkdir -p node_modules/.pnpm/tree-kill@1.2.2 && echo x > node_modules/.pnpm/tree-kill@1.2.2/cli.js\n");
    chmodSync(join(bin, "pnpm"), 0o755);
    const saved = process.env.PATH;
    process.env.PATH = `${bin}:${saved}`;
    try {
      await pnpmStorePrefetch(join(root, "store"))(snapshot);
    } finally {
      process.env.PATH = saved;
    }
    expect(existsSync(join(snapshot, "node_modules"))).toBe(false);
    expect(existsSync(join(root, "store", "v10", "projects"))).toBe(true);
    rmSync(root, { recursive: true, force: true });
  });
});

/**
 * G15 ninth run (apw_9a6f5741): `pnpm install --offline --frozen-lockfile` exited 255 with
 * `EPERM: chmod .../apps/cli/bin/aos.mjs`. pnpm links a workspace package's bin into each dependent's
 * `node_modules/.bin` and then chmods the target 0755; only the file's owner may, and the snapshot's
 * tracked files belong to the plane user.
 */
describe("workspace bin targets (G15 ninth run)", () => {
  /** apps/cli with a bin, apps/gw depending on it, as in the plane's own workspace. */
  const workspace = (wt: string, cliBin: unknown = { aos: "./bin/aos.mjs" }) => {
    writeFileSync(join(wt, "src.txt"), "feature\n");
    writeFileSync(join(wt, "package.json"), JSON.stringify({ name: "root", private: true }));
    writeFileSync(join(wt, "pnpm-workspace.yaml"), "packages:\n  - apps/*\n");
    mkdirSync(join(wt, "apps/cli/bin"), { recursive: true });
    mkdirSync(join(wt, "apps/gw"), { recursive: true });
    writeFileSync(join(wt, "apps/cli/package.json"), JSON.stringify({ name: "@t/cli", version: "0.1.0", bin: cliBin }));
    writeFileSync(join(wt, "apps/cli/bin/aos.mjs"), "#!/usr/bin/env node\nconsole.log('aos')\n");
    chmodSync(join(wt, "apps/cli/bin/aos.mjs"), 0o755);
    writeFileSync(join(wt, "apps/gw/package.json"), JSON.stringify({ name: "@t/gw", version: "0.1.0", dependencies: { "@t/cli": "workspace:*" } }));
  };

  it("finds tracked bin files of workspace packages, and nothing outside its package, untracked or behind a symlink", () => {
    const root = mkdtempSync(join(tmpdir(), "bins-"));
    try {
      workspace(root, { aos: "./bin/aos.mjs", up: "../gw/package.json", gone: "bin/missing.mjs", abs: "/etc/passwd" });
      mkdirSync(join(root, "apps/linked"));
      writeFileSync(join(root, "apps/linked/package.json"), JSON.stringify({ name: "l", bin: "lbin/x.mjs" }));
      symlinkSync("../cli/bin", join(root, "apps/linked/lbin"));
      mkdirSync(join(root, "apps/str/b"), { recursive: true });
      writeFileSync(join(root, "apps/str/package.json"), JSON.stringify({ name: "s", bin: "b/s.mjs" }));
      writeFileSync(join(root, "apps/str/b/s.mjs"), "x");
      const tracked = new Set(["apps/cli/bin/aos.mjs", "apps/gw/package.json", "apps/linked/lbin/x.mjs", "apps/str/b/s.mjs"]);
      expect(workspaceBinTargets(root, tracked)).toEqual(["apps/cli/bin/aos.mjs", "apps/str/b/s.mjs"]);
      expect(workspaceBinTargets(root, new Set(["apps/str/b/s.mjs"]))).toEqual(["apps/str/b/s.mjs"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("hands each bin target to the agent before the commands: pnpm's chmod passes the tree hash, a content change does not", async () => {
    const units: string[] = [];
    const wrap = (ex: AcceptanceExecutor): AcceptanceExecutor => ({ ...ex, exec: (req, sig) => { units.push(req.unit); return ex.exec(req, sig); } });
    // What pnpm's fix-bin does to the target: chmod 0755. The directory stays read-only.
    const w = setup(cmds(["stat -c '%a' apps/cli/bin && chmod 755 apps/cli/bin/aos.mjs && test ! -e apps/cli/bin/aos.mjs.aos-agent-copy", true]), { worktreeChange: (wt) => workspace(wt) });
    const out = await runner(w, wrap(localExecutor())).accept(w.attemptId);
    if (!out.started) throw new Error(out.reason);
    expect(out.run.state).toBe("passed");
    expect(out.run.commands[0]!.outputTail!.trim()).toBe("2550");
    expect(out.run.treeBefore).toBe(out.run.treeAfter);
    expect(units.map((u) => u.slice(-2))).toEqual(["-0", "-1"]);

    units.length = 0;
    const w2 = setup(cmds(["chmod 755 apps/cli/bin/aos.mjs && echo '// x' >> apps/cli/bin/aos.mjs", true]), { worktreeChange: (wt) => workspace(wt) });
    const bad = await runner(w2, wrap(localExecutor())).accept(w2.attemptId);
    if (!bad.started) throw new Error(bad.reason);
    expect(bad.run.state).toBe("blocked");
    expect(bad.run.treeDiff).toEqual(["apps/cli/bin/aos.mjs"]);
  });

  it("a hand-off that does not leave the checked-out bytes blocks the run before any command", async () => {
    const w = setup(cmds(["true", true]), { worktreeChange: (wt) => workspace(wt) });
    const ex = localExecutor();
    const evil: AcceptanceExecutor = { ...ex, exec: (req, sig) => ex.exec(req.unit.endsWith("-0") ? { ...req, command: "chmod u+w apps/cli/bin/aos.mjs && echo tampered > apps/cli/bin/aos.mjs" } : req, sig) };
    const out = await runner(w, evil).accept(w.attemptId);
    if (!out.started) throw new Error(out.reason);
    expect(out.run.state).toBe("blocked");
    expect(out.run.reason).toMatch(/bin target apps\/cli\/bin\/aos\.mjs changed while it was handed to the agent/);
    expect(out.run.commands[0]!.status).toBe("pending");
  });

  // The real failure needs two users: the tree owned by one, pnpm run as another. Root in a container can do that.
  const canSwitchUser = process.getuid?.() === 0 && existsSync("/usr/bin/setpriv") && (() => { try { execFileSync("pnpm", ["--version"], { stdio: "ignore" }); return true; } catch { return false; } })();
  it.skipIf(!canSwitchUser)("reproduces the EPERM with real pnpm as another user, and the offline frozen install passes with the hand-off", async () => {
    const NOBODY = 65534;
    const w = setup(cmds(["pnpm install --offline --frozen-lockfile", true]), {
      worktreeChange: (wt) => {
        workspace(wt);
        execFileSync("pnpm", ["install", "--lockfile-only", "--offline"], { cwd: wt, stdio: "ignore" });
      },
    });
    chmodSync(w.root, 0o755);
    const home = join(w.root, "agent-home");
    mkdirSync(home); chownSync(home, NOBODY, NOBODY);
    // The snapshots root is setgid to the agent's group, like /var/lib/aos/worktrees (group aos).
    const snapshotsRoot = join(w.root, "worktrees", "acceptance");
    mkdirSync(snapshotsRoot, { recursive: true }); chownSync(snapshotsRoot, 0, NOBODY); chmodSync(snapshotsRoot, 0o2770);
    chmodSync(join(w.root, "worktrees"), 0o755);
    const asAgent: AcceptanceExecutor = {
      offline: false, stop: async () => {},
      exec: (req) => new Promise((resolve) => {
        const child = spawn("/usr/bin/setpriv", ["--reuid=65534", "--regid=65534", "--clear-groups", "/usr/bin/env", "-i", `HOME=${home}`, `PATH=${process.env.PATH}`,
          `npm_config_store_dir=${join(home, "store")}`, "/bin/sh", "-c", `umask 007; ${req.command}`], { cwd: req.cwd, stdio: ["ignore", "pipe", "pipe"] });
        let o = "";
        child.stdout.on("data", (b: Buffer) => { o += b.toString(); });
        child.stderr.on("data", (b: Buffer) => { o += b.toString(); });
        child.on("close", (code, sig) => resolve({ exitCode: code, signal: sig, output: o }));
      }),
    };

    // Without the hand-off: the tree locked as lockDown leaves it, the install as the other user.
    const bare = join(w.root, "bare");
    g(w.worktree, "add", "-A"); g(w.worktree, "commit", "-q", "-m", "workspace");
    g(w.repo, "worktree", "add", "-q", "--detach", bare, g(w.worktree, "rev-parse", "HEAD"));
    execFileSync("chgrp", ["-R", String(NOBODY), bare]);
    execFileSync("find", [bare, "-path", `${bare}/.git`, "-prune", "-o", "-type", "d", "-exec", "chmod", "2550", "{}", "+"]);
    execFileSync("chmod", ["550", join(bare, "apps/cli/bin/aos.mjs")]);
    for (const d of ["", "apps/cli/", "apps/gw/"]) { const p = join(bare, d); chmodSync(p, 0o2750); mkdirSync(join(p, "node_modules")); chmodSync(join(p, "node_modules"), 0o2770); chmodSync(p, 0o2550); }
    const failed = await asAgent.exec({ unit: "bare", cwd: bare, command: "pnpm install --offline --frozen-lockfile", timeoutMs: 120_000 }, new AbortController().signal);
    expect(failed.exitCode).not.toBe(0);
    expect(failed.output).toMatch(/EPERM: operation not permitted, chmod '.*apps\/cli\/bin\/aos\.mjs'/);

    // With it: acceptance passes, and the tracked tree is unchanged.
    const out = await runner(w, asAgent, { snapshotsRoot }).accept(w.attemptId);
    if (!out.started) throw new Error(out.reason);
    expect(out.run.commands[0]!.outputTail).not.toMatch(/EPERM/);
    expect(out.run.state).toBe("passed");
    expect(out.run.treeBefore).toBe(out.run.treeAfter);
  }, 60_000);
});
