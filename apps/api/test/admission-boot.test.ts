/**
 * Agentic OS Phase 1, slice D-3: what a plane that enforces workspace admission does when it starts, and how a workspace
 * gets its first state. The boots here are real processes on the production boot code (`src/plane.ts`), over real files.
 * A crash is SIGKILL. Everything outside is fake: the provider, and a Cockpit on loopback.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { credentialPath, readCredential } from "../src/auth/credential-file.js";
import { generateOperateSecret, workspaceSecretPath, writeOperateSecretHash } from "../src/auth/operate-secret.js";
import { runWorkspaceCommand } from "../src/bin/workspace.js";
import { loadConfig, type ResolvedConfig } from "../src/config.js";
import { openDb, type Db } from "../src/db/index.js";
import { readAdmission, recordAdmission } from "../src/db/workspace-admission.js";
import type { AdmissionStatus } from "../src/modules/admission-drain.js";
import { restoreBackup, takeBackup } from "../src/modules/backup.js";
import { computeSnapshotDigest, REGISTRY_VERSION_HEADER, type RegistryAsset } from "../src/registry-contract.js";

const COCKPIT_TOKEN = "FAKE-cockpit-registry-token-not-real-d3";
const SLOW = 60_000;
/** Read from the tool that watches the first upgrade, so that both agree on what a held boot may refresh. */
const VOLATILE = new Set([...readFileSync(new URL("../../../setup/aos-hold", import.meta.url), "utf8").match(/^VOLATILE = \{([\s\S]*?)^\}/m)![1]!.matchAll(/"([a-z_]+)"/g)].map((m) => m[1]!));

interface Plane { child: ChildProcess; log(): string; exited: Promise<number | null>; stop(signal?: NodeJS.Signals): Promise<number | null> }
let home = ""; let config: ResolvedConfig; let port = 0; let db: Db | undefined; let secret = ""; let operations = 0;
let planes: Plane[] = []; let cockpit: Server | undefined; let cockpitReads = 0;

const rows = <T>(sql: string, ...args: unknown[]): T[] => { const d = openDb(config.dbPath); try { return d.prepare(sql).all(...args) as T[]; } finally { d.close(); } };
const seen = () => { const d = openDb(config.dbPath); try { return readAdmission(d, config.workspace); } finally { d.close(); } };
const actions = () => rows<{ event: string }>("SELECT event FROM admission_audit ORDER BY generation").map((r) => (JSON.parse(r.event) as { request: { action: string } }).request.action);
function move(action: "initialize" | "close" | "settle" | "seal" | "reopen") {
  const d = openDb(config.dbPath);
  try {
    const base = { workspace: config.workspace, operation: `op-${++operations}`, actor: "operator", reason: "fixture" };
    recordAdmission(d, action === "initialize" ? { ...base, action, prior: "open", expected: null } : { ...base, action, expected: readAdmission(d, config.workspace) } as Parameters<typeof recordAdmission>[1]);
  } finally { d.close(); }
}
const to = { open: ["initialize", "reopen"], closing: ["initialize", "reopen", "close"], closed: ["initialize"], sealed: ["initialize", "seal"] } as const;
const set = (phase: keyof typeof to) => { for (const action of to[phase]) move(action); };
/** Everything a boot may not touch while the workspace is held. */
function work(): Record<string, unknown[]> {
  const d = openDb(config.dbPath);
  try {
    const names = (d.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]).map((t) => t.name).filter((t) => !VOLATILE.has(t));
    return Object.fromEntries(names.map((t) => [t, d.prepare(`SELECT * FROM "${t}"`).all()]));
  } finally { d.close(); }
}

/**
 * Below the range the system hands out for port 0 (32768 and up on Linux). A port from that range, closed
 * here, can go to a parallel test's server before the plane listens on it.
 */
async function freePort(): Promise<number> {
  for (;;) {
    const port = 20_000 + Math.floor(Math.random() * 12_000);
    const s = createServer();
    const free = await new Promise<boolean>((done) => { s.once("error", () => done(false)); s.listen(port, "127.0.0.1", () => done(true)); });
    if (free) { s.close(); await once(s, "close"); return port; }
  }
}
function start(entry: "guarded" | "unguarded" = "guarded", env: Record<string, string> = {}): Plane {
  const file = `test/helpers/${entry}-entry.ts`;
  const child = spawn(process.execPath, ["--import", "tsx", file], {
    env: { PATH: process.env.PATH, HOME: home, NODE_ENV: "test", AGENT_PLANE_HOME: home, AGENT_PLANE_PROVIDER_SCOPES: "off", ...env }, stdio: ["ignore", "pipe", "pipe"],
  });
  let output = ""; for (const s of [child.stdout, child.stderr]) s.on("data", (c: Buffer) => { output += c.toString(); });
  const exited = once(child, "close").then(([code]) => code as number | null);
  const plane: Plane = { child, log: () => output, exited, stop: (signal = "SIGTERM") => { child.kill(signal); return exited; } };
  planes.push(plane);
  return plane;
}
async function boot(...how: Parameters<typeof start>): Promise<Plane> {
  const plane = start(...how); const { child } = plane;
  for (let i = 0; i < 400 && child.exitCode === null; i++) {
    // Its own log says it listens: an answer alone could come from another process on the port.
    if (plane.log().includes("Server listening at") && await fetch(`http://127.0.0.1:${port}/api/health`).then(() => true, () => false)) return plane;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`the plane did not come up:\n${plane.log()}`);
}
const reader = () => readCredential(credentialPath(config.dir)).secrets.at(-1)!.secret;
async function http(method: string, path: string, body?: object) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { authorization: `Bearer ${reader()}`, ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { code: res.status, maintenance: res.headers.get("x-aos-maintenance"), body: await res.json().catch(() => null) as Record<string, unknown> & AdmissionStatus };
}
const status = async () => (await http("GET", "/api/admission")).body as AdmissionStatus;
let printed: string[] = [];
async function command(line: string, key = secret): Promise<number> {
  printed = [];
  return runWorkspaceCommand(line.split(" "), { origin: `http://127.0.0.1:${port}`, reader: reader(), secret: key, config, print: (l) => printed.push(l) });
}
async function until(what: () => boolean | Promise<boolean>, label: string) { for (let i = 0; i < 400; i++) { if (await what()) return; await new Promise((r) => setTimeout(r, 25)); } throw new Error(`timed out waiting for ${label}`); }
/** A session that waits for an approval, so it runs until something ends it. */
async function session(): Promise<string> {
  expect((await http("POST", "/api/tasks", { goal: "work [FAKE:APPROVAL]" })).code).toBe(201);
  const id = rows<{ id: string }>("SELECT id FROM tasks ORDER BY created_at DESC LIMIT 1")[0]!.id;
  expect((await http("POST", `/api/tasks/${id}/start`, {})).code).toBe(200);
  await until(() => rows("SELECT 1 FROM approvals WHERE state = 'pending'").length > 0, "the session to wait");
  return id;
}
const past = "2020-01-01T00:00:00.000Z";
/** Work that would start at once in an open workspace: a due schedule. */
function demand() {
  const d = openDb(config.dbPath);
  d.prepare(`INSERT INTO schedules(schedule_id,kind,intent_json,cron,timezone,enabled,overlap,catch_up_window_minutes,next_fire_at,created_at,updated_at)
    VALUES('sched_due','user',?, '* * * * *','UTC',1,'skip',1440,?,?,?)`).run(JSON.stringify({ goal: "scheduled work", constraints: [], profile: "auto" }), new Date(Date.now() - 60_000).toISOString(), past, past);
  d.close();
}
const synced = () => rows<{ manifest: string | null }>("SELECT manifest FROM assistants").filter((r) => r.manifest).length;

const DIGEST = `sha256:${"a".repeat(64)}`;
function installed(): RegistryAsset[] {
  const pair = { packageDigest: DIGEST, skillId: "installed.skill:diy", serverId: "installed.diy.server", manifest: { id: "diy", name: "DIY", version: "1.0.0", intentTags: ["shelf"],
    tools: [{ name: "diy.plan", effect: "read", description: "Plan", examples: [], params: { type: "object", properties: {} } }], settings: {}, secretRefs: [], storage: { engine: "sqlite", migrations: [] }, askFirst: [],
    schedules: [{ cron: "0 9 * * *", prompt: "Review DIY projects" }], surfaces: [] } };
  return [pair.serverId, pair.skillId].map((id, n): RegistryAsset => { const i = n === 0; return ({ id, digest: DIGEST, kind: i ? "mcp_server" : "skill", nativeKind: "installed-agent", installedAgent: pair, enabled: true, installedAt: "2026-12-18T10:00:00Z",
    name: "DIY", description: "Plan", tags: [], targets: [], compatibility: { assistants: ["claude"] }, requirements: { secretRefs: [] }, conflicts: [], lineage: { origin: "library" },
    ...(i ? { mcp: { transport: "stdio", command: "node", args: [DIGEST], env: {} } } : {}) } as RegistryAsset); });
}
async function startCockpit() {
  cockpit = createServer((req, res) => {
    cockpitReads++;
    const assets = installed(); const found = req.url === "/api/v1/registry/assets" && req.headers.authorization === `Bearer ${COCKPIT_TOKEN}`;
    res.writeHead(found ? 200 : 404, { "content-type": "application/json", [REGISTRY_VERSION_HEADER]: "1.0" });
    res.end(JSON.stringify(found ? { schemaVersion: "1.0", snapshotDigest: computeSnapshotDigest(assets), assets } : {}));
  });
  cockpit.listen(0, "127.0.0.1"); await once(cockpit, "listening");
  const tokenPath = join(home, "cockpit-token"); writeFileSync(tokenPath, COCKPIT_TOKEN, { mode: 0o600 });
  return { registry: { cockpit: { enabled: true, baseUrl: `http://127.0.0.1:${(cockpit.address() as AddressInfo).port}`, tokenPath } }, composer: { assets: { allowlist: installed().map((a) => ({ id: a.id, digest: a.digest })) } } };
}
function configure(extra: object = {}) {
  writeFileSync(join(config.dir, "config.yaml"), stringify({ workspace: "personal", api: { port }, assistants: { "fake-a": { provider: "fake" } }, policy: { approvalMode: "prompt-on-escalation" }, scheduler: { enabled: true, tickMs: 1000 }, execution: { harnessModes: { single: true } }, ...extra }));
  config = loadConfig({ AGENT_PLANE_HOME: home });
}

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "admission-boot-")); cockpitReads = 0;
  port = await freePort();
  config = loadConfig({ AGENT_PLANE_HOME: home }); configure();
  openDb(config.dbPath).close();
  const made = generateOperateSecret("aow_"); secret = made.secret; writeOperateSecretHash(workspaceSecretPath(config.dir), made.hash);
});
afterEach(async () => {
  for (const p of planes) if (p.child.exitCode === null && p.child.signalCode === null) await p.stop("SIGKILL");
  planes = []; cockpit?.close(); cockpit = undefined; if (db?.open) db.close();
  rmSync(home, { recursive: true, force: true });
});

describe("a workspace whose state is missing, damaged or sealed", () => {
  it.each([
    ["missing", "unknown", () => {}],
    ["damaged", "unknown", () => { set("open"); const d = openDb(config.dbPath); d.prepare("UPDATE admission_audit SET event = '{}' WHERE generation = 1").run(); d.close(); }],
    ["sealed", "sealed", () => set("sealed")],
  ] as const)("%s: says so and does nothing else", async (_name, phase, prepare) => {
    configure(await startCockpit()); prepare(); demand();
    const before = work();
    const plane = await boot();
    await new Promise((r) => setTimeout(r, 2_500)); // two scheduler ticks
    const answer = await http("GET", "/api/admission");
    expect([answer.code, answer.maintenance, answer.body.phase]).toEqual([200, "1", phase]);
    for (const [method, path] of [["POST", "/api/tasks"], ["GET", "/api/tasks"], ["POST", "/api/admission/reopen"]] as const) expect((await http(method, path, method === "POST" ? {} : undefined)).code).toBe(503);
    expect(await plane.stop()).toBe(0);
    expect(work()).toEqual(before);
    expect([synced(), cockpitReads]).toEqual([0, 0]);
  }, SLOW);
});

describe("a closed workspace", () => {
  it("boots, answers reads, starts nothing, and stays closed over a stop and a crash", async () => {
    set("closed"); demand();
    const before = work();
    for (const signal of ["SIGTERM", "SIGKILL", "SIGTERM"] as const) {
      const plane = await boot();
      await new Promise((r) => setTimeout(r, 2_500));
      expect(await status()).toMatchObject({ phase: "closed", generation: 1, outstanding: [], demand: { schedules: 1 } });
      expect((await http("GET", "/api/tasks")).code).toBe(200);
      expect((await http("POST", "/api/tasks", { goal: "x" })).code).toBe(409);
      await plane.stop(signal);
      expect(work()).toEqual(before);
    }
    expect(synced()).toBe(0); // no assistant was asked at boot
    // The control: the same boot in an open workspace does both.
    move("reopen"); await boot();
    await until(() => rows("SELECT 1 FROM schedule_occurrences").length > 0, "the due schedule");
    expect(synced()).toBe(1);
  }, SLOW);

  it("reads the Cockpit snapshot without adding a schedule, which the next open boot adds", async () => {
    configure(await startCockpit()); set("closed");
    await (await boot()).stop();
    expect(cockpitReads).toBeGreaterThan(0);
    expect(rows("SELECT 1 FROM registry_assets").length + rows("SELECT 1 FROM registry_snapshot_assets").length).toBeGreaterThan(0);
    expect(rows("SELECT 1 FROM schedules")).toEqual([]);
    move("reopen"); await (await boot()).stop();
    expect(rows("SELECT enabled FROM schedules")).toEqual([{ enabled: 0 }]);
  }, SLOW);
});

it("a crash during a close: the next plane records what happened, and the operator finishes the close", async () => {
  set("open"); const first = await boot(); const id = await session();
  expect((await status()).outstanding.length).toBeGreaterThan(0);
  move("close"); await first.stop("SIGKILL");
  const second = await boot();
  const state = await status();
  expect(state.phase).toBe("closing"); // nothing finishes a close by itself
  expect(rows("SELECT 1 FROM runs WHERE task_id = ?", id)).toHaveLength(1);
  // The session waits for an approval nobody can deliver any more, so it is still named and the operator ends it.
  expect(state.outstanding).toContainEqual(expect.objectContaining({ kind: "run", taskId: id }));
  expect((await http("POST", `/api/tasks/${id}/cancel`, {})).code).toBe(200);
  await second.stop("SIGKILL"); // boot recovery settles a cancel; without a restart the sweep does, once a minute
  const third = await boot();
  expect(await command("wait --minutes 1")).toBe(0);
  expect(await command(`reopen --reason done --seen ${seen().generation}@${seen().epoch}`)).toBe(0);
  expect(rows("SELECT 1 FROM runs WHERE task_id = ?", id)).toHaveLength(1);
  await third.stop();
}, SLOW);

describe("a restored database", () => {
  it.each([["open", "closing"], ["closing", "closing"], ["closed", "closed"], ["sealed", "sealed"]] as const)("taken while %s comes back %s, in a fresh epoch, once", async (phase, after) => {
    set(phase); demand(); const old = seen();
    const b = await takeBackup({ dbPath: config.dbPath, localDir: join(home, "backups"), keepDays: 7 });
    if (phase === "open") { move("close"); move("settle"); move("reopen"); }
    restoreBackup({ dbPath: config.dbPath, workspaceDir: config.dir, backupPath: b.path });
    for (let round = 0; round < 2; round++) {
      const plane = await boot(); await new Promise((r) => setTimeout(r, 1_500));
      expect(await status()).toMatchObject({ phase: after, generation: old.generation + 1 });
      expect(seen().epoch).not.toBe(old.epoch);
      expect((await http("GET", "/api/tasks")).code).toBe(phase === "sealed" ? 503 : 200);
      expect(rows("SELECT 1 FROM schedule_occurrences")).toEqual([]);
      await plane.stop();
    }
    expect(actions().filter((a) => a === "restore")).toHaveLength(1);
  }, SLOW);

  it("is held even if the plane dies between recording the restore and moving the workspace", async () => {
    set("open"); const old = seen();
    const d = openDb(config.dbPath); d.prepare("INSERT INTO autopilot_restores(id, marker_digest, restored_at, detected_at) VALUES('aprs_x','x',?,?)").run(past, past); d.close();
    await boot();
    expect(await status()).toMatchObject({ phase: "closing" }); expect(seen().epoch).not.toBe(old.epoch);
  }, SLOW);

  it("from before the first set-up serves diagnostics until an operator initializes it", async () => {
    const b = await takeBackup({ dbPath: config.dbPath, localDir: join(home, "backups"), keepDays: 7 }); set("open");
    restoreBackup({ dbPath: config.dbPath, workspaceDir: config.dir, backupPath: b.path });
    const held = await boot(); expect((await status()).phase).toBe("unknown"); await held.stop();
    expect(await command("initialize --reason restored")).toBe(0);
    await boot(); expect((await status()).phase).toBe("closed");
  }, SLOW);
});

describe("the first set-up", () => {
  it("leaves the workspace closed, and the operator opens it on the running plane", async () => {
    expect(await command("initialize --reason first-setup")).toBe(0);
    expect(printed.join("\n")).toMatch(/personal: closed, position 1@/);
    expect(JSON.parse(rows<{ event: string }>("SELECT event FROM admission_audit")[0]!.event)).toMatchObject({ request: { actor: expect.stringMatching(/^op_/), reason: "first-setup", prior: "open" } });
    await boot();
    expect((await http("POST", "/api/tasks", { goal: "x" })).code).toBe(409);
    expect(await command(`reopen --reason go --seen 1@${seen().epoch}`)).toBe(0);
    expect((await http("POST", "/api/tasks", { goal: "x" })).code).toBe(201);
  }, SLOW);
  it("does not reopen while the outcome of older work is unknown", async () => {
    const d = openDb(config.dbPath); d.prepare("INSERT INTO tasks (id, goal, envelope, state, created_at, updated_at) VALUES ('AG-old','g','{}','HANDING_OFF','t','t')").run(); d.close();
    expect(await command("initialize --reason first-setup")).toBe(0);
    expect(printed.join("\n")).toContain("still running: task AG-old");
    const { buildGuardedServer } = await import("../src/server.js"); db = openDb(config.dbPath);
    const built = buildGuardedServer({ config, db, modelCatalogSources: [] });
    try {
      const inject = (async (url: string, init: RequestInit) => { const r = await built.app.inject({ method: init.method as "GET", url: url.replace(/^https?:\/\/[^/]+/, ""), headers: init.headers as Record<string, string>, ...(init.body ? { payload: init.body as string } : {}) }); return new Response(r.body, { status: r.statusCode }); }) as typeof fetch;
      const lines: string[] = [];
      const code = await runWorkspaceCommand(["reopen", "--reason", "go", "--seen", `1@${seen().epoch}`], { origin: "http://127.0.0.1:1", reader: reader(), secret, print: (l) => lines.push(l), fetch: inject });
      expect([code, seen().phase]).toEqual([3, "closed"]);
      expect(lines.at(-1)).toMatch(/^Not reopened/);
    } finally { await built.app.close(); }
  }, SLOW);
  it("happens once", async () => {
    expect(await command("initialize --reason first-setup")).toBe(0); const first = seen();
    expect(await command("initialize --reason again")).toBe(1); expect(seen()).toEqual(first);
  });
  it.each(["aow_FAKE-secret-not-real", ""])("needs the workspace secret (%j)", async (key) => {
    expect(await command("initialize --reason first-setup", key)).toBe(1); expect(printed[0]).toContain("rotate-workspace"); expect(actions()).toEqual([]);
  });
  it("needs a reason", async () => { expect(await command("initialize")).toBe(2); expect(actions()).toEqual([]); });
  it("neither creates nor migrates a database", async () => {
    rmSync(config.dbPath); expect(await command("initialize --reason first-setup")).toBe(1);
    expect(printed[0]).toContain("missing or from an older version"); expect(() => readFileSync(config.dbPath)).toThrow();
    const older = new Database(config.dbPath); older.exec("CREATE TABLE tasks (id TEXT)"); older.close();
    expect(await command("initialize --reason first-setup")).toBe(1);
    const after = new Database(config.dbPath, { readonly: true }); expect(after.prepare("SELECT name FROM sqlite_master").all()).toEqual([{ name: "tasks" }]); after.close();
  });
  it("is refused while a plane runs, and so is a second plane", async () => {
    const plane = await boot("unguarded");
    expect(await command("initialize --reason first-setup")).toBe(1); expect(printed[0]).toContain("Another plane is running");
    const second = start(); expect([await second.exited, second.log()]).toEqual([1, expect.stringContaining("Another plane is running")]);
    expect(await plane.stop()).toBe(0); expect(actions()).toEqual([]);
  }, SLOW);
});

it("an entry that does not enforce admission ignores the hold, and coming forward again finds it unchanged", async () => {
  set("closed"); const old = await boot("unguarded");
  expect((await http("GET", "/api/admission")).code).toBe(404);
  expect((await http("POST", "/api/tasks", { goal: "work while rolled back" })).code).toBe(201);
  await old.stop();
  await boot(); expect(await status()).toMatchObject({ phase: "closed", generation: 1 });
  expect((await http("POST", "/api/tasks", { goal: "x" })).code).toBe(409);
}, SLOW);

it("AOS_MAINTENANCE=1 holds an open workspace too", async () => {
  set("open"); demand(); await boot("guarded", { AOS_MAINTENANCE: "1" }); await new Promise((r) => setTimeout(r, 1_500));
  expect((await http("POST", "/api/tasks", { goal: "x" })).code).toBe(503);
  expect(rows("SELECT 1 FROM schedule_occurrences")).toEqual([]);
}, SLOW);
