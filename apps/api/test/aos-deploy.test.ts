// Deploy pipeline slice 3: setup/aos-deploy --dry-run runs the gates of design section 11.4 that come
// before any change, and changes nothing. Driven as a process against a throwaway "GitHub" (a bare repo
// plus a local HTTP server that answers like the public API), a live checkout, and a plane home whose
// database has every real migration.
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir, userInfo } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { openDb } from "../src/db/index.js";
import { readAdmission, recordAdmission } from "../src/db/workspace-admission.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const script = path.join(repoRoot, "setup/aos-deploy");
const root = mkdtempSync(path.join(tmpdir(), "aos-deploy-"));
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid",
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
};
const NOW = "2026-12-23T12:00:00Z";
const OLD = "2026-12-23T11:00:00Z";

// ---- the fake GitHub API (the same shape deploy-gate.test.ts drives) -----------------------------
let pulls: Map<string, object[]>;
let prs: Map<number, object>;
let runs: Map<string, object[]>;
let server: Server;
let api = "";
beforeAll(async () => {
  server = createServer((req, res) => {
    const send = (code: number, body: unknown) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    const p = new URL(req.url ?? "/", "http://x").pathname;
    let m = /^\/repos\/o\/r\/commits\/([0-9a-f]{40})\/pulls$/.exec(p);
    if (m) return send(200, pulls.get(m[1]!) ?? []);
    m = /^\/repos\/o\/r\/pulls\/(\d+)$/.exec(p);
    if (m) return prs.has(Number(m[1])) ? send(200, prs.get(Number(m[1]))) : send(404, {});
    m = /^\/repos\/o\/r\/commits\/([0-9a-f]{40})\/check-runs$/.exec(p);
    if (m) return send(200, { check_runs: runs.get(m[1]!) ?? [] });
    send(404, {});
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(root, { recursive: true, force: true });
});
beforeEach(() => { pulls = new Map(); prs = new Map(); runs = new Map(); });

// ---- one box -------------------------------------------------------------------------------------
let n = 0;
let prNumber = 500;
function box() {
  const dir = path.join(root, `b${n++}`);
  const origin = path.join(dir, "origin");
  const work = path.join(dir, "work");
  const op = path.join(dir, "operator");
  const home = path.join(dir, "home");
  const plane = path.join(home, ".agent-plane", "personal");
  for (const d of [origin, work, home, plane]) mkdirSync(d, { recursive: true });
  const g = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "commit.gpgsign=false", ...args], { env: GIT_ENV, encoding: "utf8" }).trim();
  g(origin, "init", "-q", "--bare", "-b", "main");
  g(work, "init", "-q", "-b", "main");
  writeFileSync(path.join(work, "a.txt"), "0\n");
  mkdirSync(path.join(work, "packages/core/src"), { recursive: true });
  writeFileSync(path.join(work, "packages/core/src/contracts.ts"), 'export const CONTROL_PLANE_API_VERSION = "2.45";\n');
  g(work, "add", "-A"); g(work, "commit", "-q", "-m", "base");
  g(work, "remote", "add", "origin", origin);
  g(work, "push", "-q", "origin", "main");
  execFileSync("git", ["clone", "-q", origin, op], { env: GIT_ENV });
  const deployed = g(op, "rev-parse", "HEAD");

  /** A PR merged into main by the owner, pushed, with green CI on it. */
  const merge = (files: Record<string, string> = { "a.txt": `${prNumber}\n` }) => {
    const head = `claude/x-${prNumber}`;
    g(work, "checkout", "-q", "-b", head);
    for (const [f, t] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(work, f)), { recursive: true });
      writeFileSync(path.join(work, f), t);
    }
    g(work, "add", "-A"); g(work, "commit", "-q", "-m", `work ${prNumber}`);
    g(work, "checkout", "-q", "main");
    g(work, "merge", "-q", "--no-ff", "-m", `Merge pull request #${prNumber}`, head);
    g(work, "push", "-q", "origin", "main");
    const sha = g(work, "rev-parse", "HEAD");
    const pr = { number: prNumber++, merge_commit_sha: sha, merged: true, merged_by: { login: "osovlanski" }, merged_at: OLD, head: { ref: head }, base: { ref: "main" } };
    pulls.set(sha, [pr]); prs.set(pr.number, pr);
    runs.set(sha, [{ id: 1, name: "check", status: "completed", conclusion: "success" }, { id: 2, name: "readiness", status: "completed", conclusion: "success" }]);
    return sha;
  };

  const dbPath = path.join(plane, "agent-plane.db");
  const db = openDb(dbPath);
  const admission = (phase: "open" | "closed" | "none") => {
    if (phase === "none") return;
    recordAdmission(db, { workspace: "personal", operation: "initialize-1", actor: "test", reason: "first-setup", action: "initialize", prior: "open", expected: null });
    if (phase === "open") {
      recordAdmission(db, { workspace: "personal", operation: "reopen-1", actor: "test", reason: "test", action: "reopen", expected: readAdmission(db, "personal")! });
    }
  };
  const cgroup = path.join(dir, "cgroup");
  mkdirSync(cgroup);

  const run = (env: Record<string, string> = {}, args = ["--dry-run"]): Promise<{ code: number | null; out: string }> =>
    new Promise((resolve) => {
      execFile("bash", [script, ...args], {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH ?? "", HOME: home, TZ: "UTC", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
          OP: op, PLANE_DIR: plane, REPO_URL: origin, GITHUB: "o/r", DEPLOY_GATE_API: api, NOW,
          CGROUP_ROOT: cgroup, PROC_ROOT: path.join(dir, "proc"), AGENT_USER: userInfo().username, DISK_MIN_MB: "1",
          ...env,
        },
      }, (error, out, err) => resolve({ code: error ? (typeof error.code === "number" ? error.code : null) : 0, out: out + err }));
    });
  return { dir, op, home, plane, dbPath, db, deployed, merge, admission, cgroup, run, g };
}

const lines = (out: string, kind: string) => out.split("\n").filter((l) => l.startsWith(kind)).map((l) => l.slice(kind.length).trim());

describe("aos-deploy --dry-run: a deploy would start", () => {
  it("an owner's merge with green CI on an idle box with the workspace open: exit 0, and nothing changed", async () => {
    const b = box();
    b.admission("open");
    const target = b.merge();
    const before = { head: b.g(b.op, "rev-parse", "HEAD"), status: b.g(b.op, "status", "--porcelain"), db: createHash("sha256").update(readFileSync(b.dbPath)).digest("hex") };
    const { code, out } = await b.run();
    expect(lines(out, "REFUSE")).toEqual([]);
    expect(lines(out, "WAIT")).toEqual([]);
    expect(out).toContain(`DRY-RUN: WOULD DEPLOY ${target} over ${b.deployed}`);
    expect(code).toBe(0);
    expect(lines(out, "PASS")).toEqual(expect.arrayContaining(["workspace: open", "class: auto", "approval and CI: approved by the merge", "tasks: 0 active", "attempts: 0 not final"]));
    expect({ head: b.g(b.op, "rev-parse", "HEAD"), status: b.g(b.op, "status", "--porcelain"), db: createHash("sha256").update(readFileSync(b.dbPath)).digest("hex") }).toEqual(before);
  });
});

describe("aos-deploy --dry-run: refused, itay decides (exit 3)", () => {
  it.each([
    ["the freeze file", (b: ReturnType<typeof box>) => { mkdirSync(path.join(b.home, ".config/aos"), { recursive: true }); writeFileSync(path.join(b.home, ".config/aos/deploy-freeze"), ""); }, "freeze:"],
    ["local changes in the live checkout", (b: ReturnType<typeof box>) => writeFileSync(path.join(b.op, "a.txt"), "local edit\n"), "checkout:"],
    ["a pending restore", (b: ReturnType<typeof box>) => writeFileSync(path.join(b.plane, "restored_at.json"), "{}"), "restore:"],
    ["a rolled-back last deploy", (b: ReturnType<typeof box>) => { mkdirSync(path.join(b.plane, "deployments")); writeFileSync(path.join(b.plane, "deployments/index.jsonl"), '{"verdict":"PASS"}\n{"verdict":"ROLLED_BACK"}\n'); }, "last deploy:"],
  ])("%s", async (_name, arrange, prefix) => {
    const b = box();
    b.admission("open");
    b.merge();
    arrange(b);
    const { code, out } = await b.run();
    expect(lines(out, "REFUSE").some((l) => l.startsWith(prefix))).toBe(true);
    expect(out).toContain("DRY-RUN: REFUSED");
    expect(code).toBe(3);
  });

  it("a migration in the range needs a human deploy, even behind a later ordinary merge", async () => {
    const b = box();
    b.admission("open");
    b.merge({ "apps/api/src/db/migrations/072_x.sql": "-- x\n" });
    b.merge();
    const { code, out } = await b.run();
    expect(lines(out, "REFUSE")).toEqual(["class: needs a human deploy (see the class lines)"]);
    expect(out).toContain("class | class: human");
    expect(code).toBe(3);
  });

  it("a merge not approved by the gate is refused, with the gate's reasons shown", async () => {
    const b = box();
    b.admission("open");
    const t = b.merge();
    (prs.get(prNumber - 1) as { merged_by: { login: string } }).merged_by.login = "someone-else";
    const { code, out } = await b.run();
    expect(out).toContain("gate | REFUSE  merged-by");
    expect(lines(out, "REFUSE")).toContain("approval and CI: refused (see the gate lines)");
    expect(code).toBe(3);
    expect(t).toMatch(/^[0-9a-f]{40}$/);
  });
});

describe("aos-deploy --dry-run: wait, nothing is wrong (exit 4)", () => {
  it("the workspace closed by itay, or never set up", async () => {
    for (const phase of ["closed", "none"] as const) {
      const b = box();
      b.admission(phase);
      b.merge();
      const { code, out } = await b.run();
      expect(lines(out, "WAIT")[0]).toMatch(/^workspace: /);
      expect(code).toBe(4);
    }
  });

  it("an active task, a non-final attempt, a window within the margin, or outside the hours", async () => {
    const b = box();
    b.admission("open");
    b.merge();
    b.db.prepare("INSERT INTO tasks (id, goal, state, envelope, created_at, updated_at) VALUES ('t1','g','RUNNING','{}',?,?)").run(NOW, NOW);
    b.db.prepare("INSERT INTO autopilot_attempts (id, item_id, attempt_no, reservation_id, state, runtime_budget_ms, created_at, updated_at) VALUES ('a1','i',1,'r1','reserving',1000,?,?)").run(NOW, NOW);
    b.db.prepare("INSERT INTO autopilot_windows (id, opens_at, closes_at, max_items, created_by, created_at) VALUES ('w1','2026-12-23T12:30:00.000Z','2026-12-23T14:00:00.000Z',1,'t',?)").run(NOW);
    const { code, out } = await b.run({ HOURS: "13-22" });
    expect(lines(out, "WAIT")).toEqual([
      "hours: 12h box time, allowed 13-22",
      expect.stringMatching(/^windows: 1 open or opening within 60 min/),
      "attempts: 1 not final",
      "tasks: 1 active",
    ]);
    expect(code).toBe(4);
    // A window further out than the margin, and the old task finished: those two clear.
    b.db.prepare("UPDATE autopilot_windows SET opens_at='2026-12-23T13:30:00.000Z'").run();
    b.db.prepare("UPDATE tasks SET state='DONE'").run();
    b.db.prepare("UPDATE autopilot_attempts SET state='cancelled'").run();
    expect((await b.run()).code).toBe(0);
  });

  it("the agent's slice: its user manager alone is idle, anything else waits", async () => {
    const b = box();
    b.admission("open");
    b.merge();
    const uid = String(userInfo().uid);
    const slice = path.join(b.cgroup, "user.slice", `user-${uid}.slice`);
    const init = path.join(slice, `user@${uid}.service`, "init.scope");
    mkdirSync(init, { recursive: true });
    const cg = (d: string, populated: 0 | 1, pids: string[] = []) => { writeFileSync(path.join(d, "cgroup.events"), `populated ${populated}\nfrozen 0\n`); writeFileSync(path.join(d, "cgroup.procs"), pids.join("\n")); };
    cg(slice, 1); cg(path.dirname(init), 1); cg(init, 1, ["10", "11"]);
    for (const [pid, comm] of [["10", "systemd"], ["11", "(sd-pam)"], ["12", "node"]] as const) {
      mkdirSync(path.join(b.dir, "proc", pid), { recursive: true });
      writeFileSync(path.join(b.dir, "proc", pid, "comm"), `${comm}\n`);
    }
    expect((await b.run()).code).toBe(0);
    const session = path.join(slice, "session-3.scope");
    mkdirSync(session);
    cg(session, 1, ["12"]);
    const { code, out } = await b.run();
    expect(lines(out, "WAIT")).toEqual([`agent slice: user-${uid}.slice/session-3.scope busy`]);
    expect(code).toBe(4);
  });
});

describe("aos-deploy: never a go by accident (exit 2)", () => {
  it("without --dry-run, with a bad target, an unreachable main, or a missing helper", async () => {
    const b = box();
    b.admission("open");
    b.merge();
    const real = await b.run({}, []);
    expect(real.code).toBe(2);
    expect(real.out).toContain("only --dry-run exists");
    expect((await b.run({}, ["--dry-run", "--target", "main"])).code).toBe(2);
    const offline = await b.run({ REPO_URL: path.join(b.dir, "nowhere") });
    expect(offline.out).toContain("BLOCKED fetch:");
    expect(offline.code).toBe(2);
    const gone = await b.run({ PLANE_DIR: path.join(b.dir, "no-plane") });
    expect(gone.out).toContain("BLOCKED database:");
    expect(gone.code).toBe(2);
  });
});
