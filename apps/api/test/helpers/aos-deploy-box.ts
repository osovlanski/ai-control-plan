// The box that the aos-deploy tests drive (design sections 11.4 and 12): setup/aos-deploy runs as a process against a throwaway "GitHub" (a bare
// repo plus a local HTTP server that answers like the public API), a live checkout, and a plane home whose
// database has every real migration. The real runs also get a fake systemctl, journalctl and pnpm: the
// "plane" is a small HTTP server that serves the release the unit's link points to, as the real one does.
import { execFile, execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir, userInfo } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach } from "vitest";
import { openDb } from "../../src/db/index.js";
import { readAdmission, recordAdmission } from "../../src/db/workspace-admission.js";
import { freePort } from "../../../../vitest.ports.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const script = path.join(repoRoot, "setup/aos-deploy");
const root = mkdtempSync(path.join(tmpdir(), "aos-deploy-"));
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid",
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
};
export const NOW = "2026-12-23T12:00:00Z";
const OLD = "2026-12-23T11:00:00Z";

// ---- the fake GitHub API (the same shape deploy-gate.test.ts drives) -----------------------------
export let pulls: Map<string, object[]>;
export let prs: Map<number, object>;
export let runs: Map<string, object[]>;
/** The rules on main, as GitHub lists them. */
export let rules: object[];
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
    if (p === "/repos/o/r/rules/branches/main") return send(200, rules);
    send(404, {});
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  pulls = new Map(); prs = new Map(); runs = new Map();
  rules = [{ type: "pull_request" }, { type: "non_fast_forward" }, { type: "required_status_checks", parameters: { required_status_checks: [{ context: "check" }] } }];
});

// ---- one box -------------------------------------------------------------------------------------
let n = 0;
export let prNumber = 500;
export function box() {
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
  writeFileSync(path.join(work, ".gitignore"), "node_modules/\ndist/\n");
  mkdirSync(path.join(work, "packages/core/src"), { recursive: true });
  writeFileSync(path.join(work, "packages/core/src/contracts.ts"), 'export const CONTROL_PLANE_API_VERSION = "2.45";\n');
  // The real migrations and the real code that runs them: the database below has all of them.
  mkdirSync(path.join(work, "apps/api/src"), { recursive: true });
  cpSync(path.join(repoRoot, "apps/api/src/db"), path.join(work, "apps/api/src/db"), { recursive: true });
  writeFileSync(path.join(work, "apps/api/package.json"), '{ "name": "@agent-plane/api", "type": "module" }\n');
  g(work, "add", "-A"); g(work, "commit", "-q", "-m", "base");
  g(work, "remote", "add", "origin", origin);
  g(work, "push", "-q", "origin", "main");
  execFileSync("git", ["clone", "-q", origin, op], { env: GIT_ENV });
  const deployed = g(op, "rev-parse", "HEAD");

  /** A PR merged into main by the owner, pushed, with green CI on it. */
  const merge = (files: Record<string, string | Buffer> = { "a.txt": `${prNumber}\n` }) => {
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
  /** A provider run, still open unless `ended`, under a task that waits for its operator. */
  const openRun = (ended: string | null = null) => {
    db.prepare("INSERT INTO assistants (id, provider) VALUES ('a','fake')").run();
    db.prepare("INSERT INTO tasks (id, goal, state, envelope, created_at, updated_at) VALUES ('t1','g','WAITING_INPUT','{}',?,?)").run(NOW, NOW);
    db.prepare("INSERT INTO runs (id, task_id, assistant_id, state, started_at, ended_at) VALUES ('r1','t1','a','ACTIVE',?,?)").run(NOW, ended);
  };
  const cgroup = path.join(dir, "cgroup");
  mkdirSync(cgroup);

  const run = (env: Record<string, string> = {}, args = ["--dry-run"], stdin = "", hangUpAt = ""): Promise<{ code: number | null; out: string }> =>
    new Promise((resolve) => {
      const child = execFile("bash", [script, ...args], {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH ?? "", HOME: home, TZ: "UTC", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
          OP: op, PLANE_DIR: plane, REPO_URL: origin, GITHUB: "o/r", DEPLOY_GATE_API: api, NOW,
          CGROUP_ROOT: cgroup, PROC_ROOT: path.join(dir, "proc"), AGENT_USER: userInfo().username, DISK_MIN_MB: "1",
          ...env,
        },
      }, (error, out, err) => resolve({ code: error ? (typeof error.code === "number" ? error.code : null) : 0, out: out + err }));
      let seen = "";
      if (hangUpAt) child.stdout?.on("data", (d) => { if ((seen += d).includes(hangUpAt)) { child.stdout?.destroy(); child.stderr?.destroy(); } });
      child.stdin?.on("error", () => { /* it left without reading */ });
      child.stdin?.end(stdin);
    });
  return { dir, op, home, plane, dbPath, db, deployed, merge, admission, openRun, cgroup, run, g };
}

export const lines = (out: string, kind: string) => out.split("\n").filter((l) => l.startsWith(`${kind} `)).map((l) => l.slice(kind.length).trim());

// ---- real runs -----------------------------------------------------------------------------------

const PLANE = `
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
const release = realpathSync(process.env.OP);
const Database = createRequire(${JSON.stringify(path.join(repoRoot, "apps/api/package.json"))})("better-sqlite3");
const db = new Database(process.env.DB, { readonly: true });
const ran = db.prepare("SELECT name FROM schema_migrations").pluck().all();
db.close();
if (readdirSync(release + "/apps/api/src/db/migrations").some((f) => !ran.includes(f))) {
  execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", 'const { openDb } = await import(process.cwd() + "/src/db/index.ts"); openDb(process.env.DB).close();'], { cwd: release + "/apps/api" });
}
if (existsSync(release + "/BROKEN_BOOT")) process.exit(1);
createServer((req, res) => {
  const send = (code, body = "") => { res.writeHead(code); res.end(body); };
  if (req.url === "/") return existsSync(release + "/BROKEN_WEB") ? send(503) : send(200, readFileSync(release + "/apps/web/dist/index.html"));
  if (req.url.startsWith("/assets/")) return send(200, "js");
  if (req.url === "/api/admission" && existsSync(release + "/UNGUARDED")) return send(404);
  send(401);
}).listen(Number(process.env.PORT), "127.0.0.1");
`;

/** A box that can really deploy: tools, a unit, a running plane, and the ntfy topic. */
export async function liveBox() {
  const b = box();
  b.admission("open");
  const bin = path.join(b.home, "bin");
  const state = path.join(b.dir, "systemd");
  const releases = path.join(b.dir, "releases");
  for (const d of [bin, state]) mkdirSync(d);
  const port = String(await freePort());
  const tool = (name: string, body: string) => { writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\n${body}\n`); chmodSync(path.join(bin, name), 0o755); };
  writeFileSync(path.join(state, "plane.mjs"), PLANE);
  tool("systemctl", `
S=${state}; shift; verb=$1; shift
echo "$verb $*" >> $S/calls
case "$verb" in
  restart)
    [ ! -f $S/pid ] || { kill $(cat $S/pid) 2>/dev/null; while kill -0 $(cat $S/pid) 2>/dev/null; do sleep 0.05; done; }
    OP=${b.op} DB=${b.dbPath} PORT=${port} setsid node $S/plane.mjs > /dev/null 2>&1 < /dev/null &
    echo $! > $S/pid; date '+%Y-%m-%d %H:%M:%S' > $S/since
    for _ in $(seq 200); do kill -0 $(cat $S/pid) 2>/dev/null && ! (exec 3<>/dev/tcp/127.0.0.1/${port}) 2>/dev/null || break; sleep 0.05; done
    [ ! -f $S/on-restart ] || bash $S/on-restart ;;
  start) [ ! -f $S/backup-fails ] || exit 1; touch $S/backed-up; python3 -I $S/backup.py; [ ! -f $S/on-backup ] || bash $S/on-backup ;;
  show) case "$3" in
    ActiveState) kill -0 $(cat $S/pid) 2>/dev/null && echo active || echo failed ;;
    NRestarts) echo 0 ;;
    ActiveEnterTimestamp) cat $S/since ;;
    WorkingDirectory) echo ${b.op} ;;
  esac ;;
esac; exit 0`);
  const copy = path.join(b.dir, "backup.db");
  writeFileSync(path.join(state, "backup.py"), `import sqlite3\na = sqlite3.connect(${JSON.stringify(b.dbPath)}); b = sqlite3.connect(${JSON.stringify(copy)})\na.backup(b); b.close()\n`);
  tool("journalctl", `
case "$*" in *"-u aos-backup.service --since @"*) printf '{\n  "backup": {\n    "integrity": "ok"\n  },\n  "path": "${copy}",\n}\naos-backup: off-host copy done\n' ;; esac`);
  tool("pnpm", `
case "$*" in
  *" exec node "*) cd apps/api && mkdir -p node_modules && ln -sfn ${repoRoot}/apps/api/node_modules/{better-sqlite3,tsx} node_modules/ || exit 1
    while [ "$1" != exec ]; do shift; done; shift; exec "$@" ;;
  install*) mkdir -p node_modules ;;
  *build) [ ! -f BROKEN_BUILD ] || { echo "vite: no"; exit 1; }
    mkdir -p apps/web/dist/assets; sha=$(git rev-parse HEAD); echo js > apps/web/dist/assets/index-$sha.js
    printf '{"commit": "%s", "dirty": false}\\n' $sha > apps/web/dist/build.json
    printf '<meta name="agent-plane-build" content="%s"><script src="/assets/index-%s.js"></script>\\n' $sha $sha > apps/web/dist/index.html ;;
  *config:check*) [ ! -f ${state}/on-config ] || [ ! -f ${state}/backed-up ] || bash ${state}/on-config; [ ! -f BROKEN_CONFIG ] || { echo "config REFUSED"; exit 1; }; [ -f SILENT_CONFIG ] || echo "config ok: x" ;;
esac`);
  const messages: string[] = [];
  const ntfy = createServer((req, res) => { let t = ""; req.on("data", (d) => (t += d)).on("end", () => { messages.push(`${req.url} ${t}`); res.end("{}"); }); });
  await new Promise<void>((r) => ntfy.listen(0, "127.0.0.1", r));
  const topic = path.join(b.home, "topic");
  writeFileSync(topic, "FAKE-topic-not-real\n", { mode: 0o600 });
  const PATH = `${bin}:${process.env.PATH ?? ""}`;
  const env = {
    PATH, TOOLS_PATH: PATH, RELEASES: releases, PORT: port, SOAK: "0", WAIT: "8", TOPIC_FILE: topic, AOS_DEPLOY_AS_ROOT: "1",
    NTFY_SERVER: `http://127.0.0.1:${(ntfy.address() as AddressInfo).port}`,
  };
  const build = () => execFileSync("pnpm", ["build"], { cwd: b.op, env: { ...GIT_ENV, PATH } });
  const deploy = (args: string[], stdin = "yes\n", more: Record<string, string> = {}, hangUpAt = "") => b.run({ ...env, ...more }, args, stdin, hangUpAt);
  // The unit's first start, on the plain checkout, as on the box today.
  build();
  execFileSync("systemctl", ["--user", "restart", "u"], { env: { ...process.env, PATH } });
  const index = () => existsSync(path.join(b.plane, "deployments/index.jsonl")) ? readFileSync(path.join(b.plane, "deployments/index.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>) : [];
  const restarts = () => readFileSync(path.join(state, "calls"), "utf8").split("\n").filter((l) => l.startsWith("restart ")).length - 1;
  const served = async () => /content="([0-9a-f]{40})"/.exec(await (await fetch(`http://127.0.0.1:${port}/`)).text())?.[1];
  stops.push(() => { try { process.kill(Number(readFileSync(path.join(state, "pid"), "utf8"))); } catch { /* it is down */ } ntfy.close(); });
  /** SQL that runs in the middle of a deploy: during the backup, the config check after it, or right after a restart. */
  const hook = (name: "on-backup" | "on-config" | "on-restart", sql: string[]) => {
    writeFileSync(path.join(state, `${name}.py`), `import sqlite3\nc = sqlite3.connect(${JSON.stringify(b.dbPath)})\nfor s in ${JSON.stringify(sql)}: c.execute(s)\nc.commit()\n`);
    writeFileSync(path.join(state, name), `python3 -I ${path.join(state, `${name}.py`)}\n`);
  };
  return { ...b, copy, hook, deploy, index, restarts, served, messages, releases, state, topic, freeze: path.join(b.home, ".config/aos/deploy-freeze"), progress: path.join(b.plane, "deployments/in-progress.json") };
}
const stops: (() => void)[] = [];
afterEach(() => { for (const stop of stops.splice(0)) stop(); });

