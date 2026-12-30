/**
 * The installed agents' stores in the nightly backup, and the restore of one of them. The agents, rows and
 * folders are made up. The last test runs the real command under the real `setup/aos-backup`.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AGENT_COPY_RE, backupAgentStores, latestAgentCopy, listAgentCopies, pruneAgentCopies, restoreAgentStore } from "../src/modules/agent-store-backup.js";
import { directoryDestination, listLocal, pruneLocal } from "../src/modules/backup.js";
import { RESTORE_MARKER_FILE } from "../src/modules/autopilot-restore.js";

const repoRoot = resolve(import.meta.dirname, "../../..");
const T0 = new Date("2030-01-10T03:30:00.000Z");
const DAY = 86_400_000;
let root: string, agentsDir: string, localDir: string;
let child: ChildProcess | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "agent-stores-"));
  agentsDir = join(root, "installed-agents");
  localDir = join(root, "backups");
  mkdirSync(agentsDir);
  mkdirSync(localDir);
});
afterEach(async () => {
  if (child && child.exitCode === null && child.signalCode === null) await new Promise((done) => { child!.once("exit", done); child!.kill("SIGKILL"); });
  child = undefined;
  rmSync(root, { recursive: true, force: true });
});

const storeOf = (agent: string, store = agent) => join(agentsDir, agent, `${store}.sqlite`);
function makeStore(agent: string, rows: string[], store = agent): string {
  mkdirSync(join(agentsDir, agent), { recursive: true });
  const db = new Database(storeOf(agent, store));
  db.exec("CREATE TABLE notes(id INTEGER PRIMARY KEY, body TEXT NOT NULL)");
  for (const r of rows) db.prepare("INSERT INTO notes(body) VALUES (?)").run(r);
  db.pragma("user_version = 3");
  db.close();
  return storeOf(agent, store);
}
function rowsOf(path: string): string[] {
  const db = new Database(path, { readonly: true });
  try { return (db.prepare("SELECT body FROM notes ORDER BY id").all() as Array<{ body: string }>).map((r) => r.body); } finally { db.close(); }
}
const backup = (more: Partial<Parameters<typeof backupAgentStores>[0]> = {}) => backupAgentStores({ agentsDir, localDir, keepDays: 7, now: () => T0, ...more });
/** Another process that runs `body` with an open `db` on `path`, and says when it is ready. */
async function other(path: string, body: string): Promise<void> {
  const from = join(repoRoot, "apps/api/package.json");
  child = spawn(process.execPath, ["-e", `const Database = require("node:module").createRequire(${JSON.stringify(from)})("better-sqlite3"); const db = new Database(${JSON.stringify(path)}); ${body}`], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  await new Promise<void>((ready, reject) => { child!.once("message", () => ready()); child!.once("exit", () => reject(new Error("the other process ended early"))); });
}

describe("the installed agents' stores in the nightly backup", () => {
  it("two agents are backed up, damaged and restored, and every row is back", async () => {
    const rows = { alpha: ["one", "two", "שלוש"], beta: Array.from({ length: 500 }, (_, i) => `row ${i} ${"x".repeat(200)}`) };
    for (const [agent, r] of Object.entries(rows)) makeStore(agent, r);
    const offsite = join(root, "offsite");
    const r = await backup({ destination: directoryDestination(offsite, AGENT_COPY_RE) });
    expect(r).toMatchObject({ failed: [], skipped: [], pruned: [] });
    expect(r.copied).toMatchObject([{ agent: "alpha", store: "alpha", integrity: "ok", schemaVersion: 3 }, { agent: "beta" }]);
    const names = ["installed-agent.alpha.alpha.20300110T033000Z", "installed-agent.beta.beta.20300110T033000Z"].flatMap((n) => [`${n}.json`, `${n}.sqlite`]);
    for (const dir of [localDir, offsite]) {
      expect(readdirSync(dir).sort()).toEqual(names);
      for (const n of names) expect(statSync(join(dir, n)).mode & 0o777).toBe(0o600);
    }

    writeFileSync(storeOf("alpha"), "not a database");
    writeFileSync(storeOf("alpha") + "-journal", "left by a killed process");
    rmSync(storeOf("beta"));
    for (const agent of ["alpha", "beta"] as const) {
      const got = await directoryDestination(offsite, AGENT_COPY_RE).get(latestAgentCopy(listAgentCopies(offsite), agent), join(root, "fetched"));
      const back = restoreAgentStore({ agentsDir, agent, copyPath: got, now: () => T0 });
      expect(rowsOf(storeOf(agent))).toEqual(rows[agent]);
      expect(statSync(storeOf(agent)).mode & 0o777).toBe(0o600);
      const aside = `${storeOf(agent)}.pre-restore-20300110T033000Z`;
      expect(back.movedAside).toEqual(agent === "alpha" ? [aside, `${aside}-journal`] : []);
    }
    expect(readFileSync(`${storeOf("alpha")}.pre-restore-20300110T033000Z`, "utf8")).toBe("not a database");
    expect(readdirSync(root)).not.toContain(RESTORE_MARKER_FILE);
  });

  it("a store that another process is writing to is copied whole", async () => {
    const path = makeStore("alpha", []);
    // Each transaction adds two rows that belong together; half a transaction would show as an odd count.
    await other(path, `db.exec("CREATE TABLE pairs(n INTEGER, half INTEGER)"); const add = db.prepare("INSERT INTO pairs VALUES (?, ?)");
      let n = 0; const go = () => { const end = Date.now() + 5; while (Date.now() < end) { db.transaction(() => { add.run(n, 1); add.run(n, 2); })(); n++; } if (n > 20 && process.connected) { process.send("writing"); process.disconnect(); } setImmediate(go); }; go();`);
    let last = 0;
    for (let i = 0; i < 5; i++) {
      const r = await backup({ now: () => new Date(T0.getTime() + i * 1000) });
      expect(r.failed).toEqual([]);
      const db = new Database(join(localDir, r.copied[0]!.name), { readonly: true });
      const { rows, max } = db.prepare("SELECT COUNT(*) AS rows, MAX(n) AS max FROM pairs").get() as { rows: number; max: number };
      db.close();
      expect(rows).toBe(2 * (max + 1)); // every pair up to the newest one, and both halves of each
      expect(max).toBeGreaterThan(last);
      last = max;
    }
  });

  it("a store that stays locked is a failure, never an empty copy", async () => {
    await other(makeStore("alpha", ["kept"]), `db.exec("BEGIN EXCLUSIVE; INSERT INTO notes(body) VALUES ('half')"); process.send("locked"); setInterval(() => {}, 60000);`);
    const r = await backup({ lockWaitMs: 200 });
    expect(r.copied).toEqual([]);
    expect(r.failed).toEqual([{ agent: "alpha", store: "alpha", error: expect.stringMatching(/locked/) }]);
    expect(readdirSync(localDir)).toEqual([]);
  });

  it("one broken store is reported and the others are copied; links and other files are not followed", async () => {
    makeStore("alpha", ["a"]);
    makeStore("beta", ["b"]);
    writeFileSync(storeOf("beta"), "damaged ".repeat(1000));
    makeStore("gamma", ["c"], "first");
    makeStore("gamma", ["d"], "second");
    mkdirSync(join(agentsDir, "empty"));
    writeFileSync(storeOf("empty"), "");
    mkdirSync(join(agentsDir, "Bad.Name"));
    writeFileSync(join(agentsDir, "Bad.Name", "x.sqlite"), "x");
    writeFileSync(join(agentsDir, "alpha", "state.json"), "{}");
    writeFileSync(join(agentsDir, "loose.sqlite"), "x");
    symlinkSync(storeOf("alpha"), join(agentsDir, "alpha", "link.sqlite"));
    symlinkSync(join(agentsDir, "alpha"), join(agentsDir, "linked"));
    mkdirSync(join(agentsDir, "alpha", "folder.sqlite"));
    const r = await backup();
    expect(r.copied.map((c) => `${c.agent}/${c.store}`)).toEqual(["alpha/alpha", "gamma/first", "gamma/second"]);
    expect(r.failed.map((f) => `${f.agent}/${f.store}`)).toEqual(["Bad.Name/x", "beta/beta", "empty/empty"]);
    expect(r.skipped).toEqual(["alpha/folder.sqlite", "alpha/link.sqlite", "linked"]);
    expect(readdirSync(localDir)).toHaveLength(6);
  });

  it("reports a destination that fails and keeps the local copy; no agents folder is not a failure", async () => {
    expect(await backup({ agentsDir: join(root, "none") })).toEqual({ copied: [], failed: [], skipped: [], pruned: [] });
    makeStore("alpha", ["a"]);
    writeFileSync(join(root, "a-file"), "");
    const r = await backup({ destination: directoryDestination(join(root, "a-file")) });
    expect(r.failed).toEqual([{ agent: "alpha", store: "alpha", error: expect.stringMatching(/copied locally, but not to dir:/) }]);
    expect(listAgentCopies(localDir)).toHaveLength(1);
  });

  it("prunes old copies, only its own, and keeps the newest copy of each store", async () => {
    const name = (agent: string, day: string) => `installed-agent.${agent}.${agent}.203001${day}T033000Z.sqlite`;
    const others = ["notes.txt", "alpha.sqlite", "installed-agent.alpha.20300101T033000Z.sqlite", "agent-plane-20300101T033000Z.db"];
    for (const n of [name("alpha", "01"), name("alpha", "02"), name("alpha", "08"), name("gone", "01"), name("gone", "02"), ...others]) writeFileSync(join(localDir, n), "x");
    writeFileSync(join(localDir, name("alpha", "01").replace(".sqlite", ".json")), "{}");
    const pruned = pruneAgentCopies(localDir, 7, new Date(T0.getTime()));
    expect(pruned).toEqual([name("alpha", "01"), name("alpha", "02"), name("gone", "01")]);
    expect(readdirSync(localDir).sort()).toEqual([...others, name("alpha", "08"), name("gone", "02")].sort());
    // The plane's own prune and list do not see the agents' copies.
    expect(listLocal(localDir)).toEqual(["agent-plane-20300101T033000Z.db"]);
    expect(pruneLocal(localDir, 7, new Date(T0.getTime() + 30 * DAY))).toEqual(["agent-plane-20300101T033000Z.db"]);
    expect(listAgentCopies(localDir)).toHaveLength(2);
  });

  it("restore refuses an open store, a changed copy, another agent's copy, a missing agent and an ambiguous latest", async () => {
    const path = makeStore("alpha", ["a"]);
    makeStore("alpha", ["b"], "second");
    makeStore("beta", ["b"]);
    const r = await backup();
    const copy = join(localDir, r.copied[0]!.name);
    const unchanged = () => { expect(rowsOf(path)).toEqual(["a"]); expect(readdirSync(join(agentsDir, "alpha")).sort()).toEqual(["alpha.sqlite", "second.sqlite"]); };

    expect(() => latestAgentCopy(listAgentCopies(localDir), "alpha")).toThrow(/several stores.*--store/);
    expect(latestAgentCopy(listAgentCopies(localDir), "alpha", "second")).toMatch(/^installed-agent\.alpha\.second\./);
    expect(() => latestAgentCopy(listAgentCopies(localDir), "delta")).toThrow(/no copy of delta/);
    expect(() => restoreAgentStore({ agentsDir, agent: "beta", copyPath: copy })).toThrow(/a copy of alpha, not of beta/);
    expect(() => restoreAgentStore({ agentsDir, agent: "alpha", copyPath: path })).toThrow(/not a copy/);
    expect(() => restoreAgentStore({ agentsDir, agent: "alpha", copyPath: copy, procRoot: join(root, "no-proc") })).toThrow(/needs Linux/);

    await other(path, `db.prepare("SELECT 1 FROM notes").get(); process.send("open"); setInterval(() => {}, 60000);`);
    expect(() => restoreAgentStore({ agentsDir, agent: "alpha", copyPath: copy })).toThrow(new RegExp(`process\\(es\\) ${child!.pid} hold`));
    unchanged();

    writeFileSync(copy, Buffer.concat([readFileSync(copy), Buffer.from("x")]));
    expect(() => restoreAgentStore({ agentsDir, agent: "alpha", copyPath: copy })).toThrow(/does not match its manifest/);
    unchanged();
    rmSync(join(agentsDir, "beta"), { recursive: true });
    expect(() => restoreAgentStore({ agentsDir, agent: "beta", copyPath: join(localDir, r.copied[2]!.name) })).toThrow(/install the agent in Cockpit first/);
  });
});

describe("the real command under setup/aos-backup", () => {
  it("a broken store does not stop the plane's copy or the off-host step, and is named in the output", () => {
    const home = join(root, "home"), work = join(home, "plane/personal"), bin = join(root, "bin");
    agentsDir = join(home, ".cockpit/installed-agents");
    mkdirSync(agentsDir, { recursive: true });
    mkdirSync(work, { recursive: true });
    const plane = new Database(join(work, "agent-plane.db"));
    plane.exec("CREATE TABLE schema_migrations(name TEXT); INSERT INTO schema_migrations VALUES ('001_x.sql')");
    plane.close();
    makeStore("alpha", ["a"]);
    makeStore("beta", ["b"]);
    writeFileSync(storeOf("beta"), "damaged ".repeat(1000));
    const hook = join(root, "hook");
    writeFileSync(hook, `#!/usr/bin/env bash\necho "$1" > "${root}/hook-got"\n`);
    chmodSync(hook, 0o700);
    // pnpm fetches its pinned version into a new HOME, so a stand-in runs the same command without it.
    mkdirSync(bin);
    writeFileSync(join(bin, "pnpm"), `#!/usr/bin/env bash\n[[ "$1 $2 $3" == "--filter @agent-plane/api exec" ]] || exit 9\nshift 3\ncd apps/api && exec "$@"\n`, { mode: 0o755 });
    const env = { PATH: `${bin}:${process.env.PATH}`, HOME: home, AGENT_PLANE_HOME: join(home, "plane"), AOS_REPO_DIR: repoRoot, AOS_BACKUP_HOOK: hook, JOURNAL_STREAM: "1:1" };
    const r = spawnSync("bash", [join(repoRoot, "setup/aos-backup")], { encoding: "utf8", env, timeout: 20_000 });
    expect(r.stderr).toMatch(/^<3>agent store NOT backed up: beta\/beta: /m);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("off-host copy done");
    // setup/aos-deploy takes the last line of this form as the plane's copy.
    const paths = [...r.stdout.matchAll(/^ *"path": "(.*)",*$/gm)].map((m) => m[1]!);
    expect(paths).toEqual([expect.stringMatching(/\/agent-plane-\d{8}T\d{6}Z\.db$/)]);
    expect(readFileSync(join(root, "hook-got"), "utf8").trim()).toBe(paths[0]);
    expect(listAgentCopies(join(work, "backups"))).toHaveLength(1);

    const cli = (...args: string[]) => spawnSync(process.execPath, ["--import", "tsx", "src/bin/autopilot-backup.ts", ...args], { encoding: "utf8", env, timeout: 20_000, cwd: join(repoRoot, "apps/api") });
    writeFileSync(storeOf("alpha"), "damaged");
    const back = cli("--", "restore-agent", "--agent", "alpha", "--from", "latest");
    expect(back.stderr).toBe("");
    expect(JSON.parse(back.stdout)).toMatchObject({ restored: { agent: "alpha" }, store: storeOf("alpha") });
    expect(rowsOf(storeOf("alpha"))).toEqual(["a"]);
    expect(existsSync(join(work, RESTORE_MARKER_FILE))).toBe(false);
    expect(JSON.parse(cli("list").stdout)).toMatchObject({ local: [expect.stringMatching(/^agent-plane-/)], agents: { local: [expect.stringMatching(/^installed-agent\.alpha\./)] } });
    expect(cli("restore-agent", "--agent", "beta", "--from", "latest")).toMatchObject({ status: 1, stderr: expect.stringMatching(/no copy of beta/) });
  });
});
