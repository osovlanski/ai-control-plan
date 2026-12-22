/**
 * Agentic OS Phase 1, slice D-1: closing becomes closed only when nothing that was let out before is still going.
 * The rows are checked one state at a time, then real sessions and calls are left running across a close.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AssistantId } from "@agent-plane/core";
import { credentialPath, readCredential } from "../src/auth/credential-file.js";
import { loadConfig, type ResolvedConfig } from "../src/config.js";
import { openDb, type Db } from "../src/db/index.js";
import { readAdmission, recordAdmission } from "../src/db/workspace-admission.js";
import { StillOutstanding, admissionStatus, outstanding, settleAdmission, type AdmissionStatus } from "../src/modules/admission-drain.js";
import { configureExitProofs, stopExitWatches } from "../src/modules/attempts.js";
import { FakeExitEvidence, setExitEvidence } from "../src/modules/exit-evidence.js";
import { scheduleDailyJobs } from "../src/modules/jobs.js";
import type { CatalogSource } from "../src/modules/model-catalog.js";
import type { EventRetention } from "../src/modules/retention.js";
import { TaskAdmission } from "../src/modules/task-admission.js";
import { TaskStore } from "../src/modules/tasks.js";
import { buildGuardedServer, buildServer, type BuiltServer, type ServerDeps } from "../src/server.js";

const A = "fake-a" as AssistantId;
const AT = "2030-01-01T00:00:00.000Z";
let home = ""; let config: ResolvedConfig; let db: Db; let peer: Db; let built: BuiltServer | undefined; let gate: TaskAdmission; let operations = 0;

const request = () => ({ workspace: config.workspace, operation: `op-${++operations}`, actor: "operator", reason: "maintenance", expected: readAdmission(peer, config.workspace) });
const move = (action: "close" | "reopen") => recordAdmission(peer, { ...request(), action });
const settle = () => settleAdmission(db, gate, request());
const phase = () => readAdmission(peer, config.workspace).phase;
const named = () => outstanding(db, gate).map((o) => `${o.kind} ${o.state}`);
/** What the plane's own settle names; it must leave the workspace closing. */
function refusal(): string[] {
  const before = peer.prepare("SELECT COUNT(*) AS n FROM admission_audit").get();
  try { settle(); } catch (err) {
    expect(err).toBeInstanceOf(StillOutstanding);
    expect(phase()).toBe("closing");
    expect(peer.prepare("SELECT COUNT(*) AS n FROM admission_audit").get()).toEqual(before);
    return (err as StillOutstanding).items.map((o) => `${o.kind} ${o.state}`);
  }
  throw new Error("the workspace settled");
}
function files() {
  home = mkdtempSync(join(tmpdir(), "admission-drain-"));
  config = loadConfig({ AGENT_PLANE_HOME: home });
  config.assistants = { [A]: { provider: "fake" } };
  db = openDb(config.dbPath); peer = openDb(config.dbPath);
}
function initialize() {
  recordAdmission(peer, { workspace: config.workspace, operation: `op-${++operations}`, actor: "operator", reason: "fixture", action: "initialize", prior: "open", expected: null });
  move("reopen");
}
async function boot(opts: { harness?: boolean; guarded?: boolean; deps?: Partial<ServerDeps> } = {}) {
  files(); initialize();
  config.execution.harnessModes.single = opts.harness ?? true;
  config.policy.approvalMode = "prompt-on-escalation";
  config.scheduler = { ...config.scheduler, enabled: true, quotaProbe: true };
  built = (opts.guarded === false ? buildServer : buildGuardedServer)({ config, db, modelCatalogSources: [], quotaProbeFn: async () => ({ status: "ok", buckets: [] }), ...opts.deps });
  built.registry.init();
  await built.registry.syncAll();
  setExitEvidence(db, new FakeExitEvidence());
  configureExitProofs(db, { watchMs: 5 });
}
const headers = () => ({ authorization: `Bearer ${readCredential(credentialPath(config.dir)).secrets[0]!.secret}` });
const post = (url: string, payload: object = {}) => built!.app.inject({ method: "POST", url, payload, headers: headers() });
const status = async () => { const r = await built!.app.inject({ method: "GET", url: "/api/admission", headers: headers() }); expect(r.statusCode).toBe(200); return r.json() as AdmissionStatus; };
const waitsFor = async () => (await status()).outstanding.map((o) => `${o.kind} ${o.state}`);
async function until(what: () => boolean | Promise<boolean>, label: string) {
  for (let i = 0; i < 1500; i++) { if (await what()) return; await new Promise((r) => setTimeout(r, 2)); }
  throw new Error(`timed out waiting for ${label}`);
}
/** A call that stays out until `finish`. */
function gated() { let finish!: () => void; const wait = new Promise<void>((r) => { finish = r; }); return { wait, finish }; }

afterEach(async () => {
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs();
  if (built) { await built.orchestrator.shutdown(); await built.app.close(); built = undefined; }
  if (db?.open) { stopExitWatches(db); db.close(); }
  if (peer?.open) peer.close();
  rmSync(home, { recursive: true, force: true });
});

describe("what a close waits for", () => {
  function rows() {
    files(); initialize(); gate = new TaskAdmission(db, config.workspace);
    db.pragma("foreign_keys = OFF"); db.pragma("ignore_check_constraints = ON");
    for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND sql LIKE 'CREATE UNIQUE%'").all() as { name: string }[]) db.exec(`DROP INDEX ${name}`); // one live row per state here
  }
  /** Inserts a row with the given columns and a filler for every other required one. */
  function insert(table: string, values: Record<string, unknown>) {
    const columns = (db.pragma(`table_info(${table})`) as { name: string; type: string; notnull: number; dflt_value: unknown; pk: number }[])
      .filter((c) => !(c.name in values) && (c.notnull || c.pk) && c.dflt_value === null && !(c.pk && c.type === "INTEGER"));
    const row: Record<string, unknown> = { ...values };
    for (const c of columns) row[c.name] = c.type === "INTEGER" ? ++operations : /_at$/.test(c.name) ? AT : `x-${++operations}`;
    db.prepare(`INSERT INTO ${table} (${Object.keys(row).join(",")}) VALUES (${Object.keys(row).map(() => "?").join(",")})`).run(...Object.values(row));
  }

  // Every state the schema allows, and which of them still wait. A new state is not in either list, so it fails below.
  const cases: [kind: string, table: string, column: string, waits: string[], done: string[]][] = [
    ["task", "tasks", "state", ["ROUTING", "RUNNING", "HANDING_OFF"], ["CREATED", "WAITING_INPUT", "WAITING_RESOURCE", "COMPLETED", "FAILED", "CANCELLED"]],
    ["attempt", "execution_attempts", "state", ["held", "starting", "live", "stopping", "ambiguous"], ["queued", "settled", "dropped"]],
    ["dispatch", "dispatches", "phase", ["reserved", "start_attempted"], ["started", "reparked", "aborted", "cancelled"]],
    ["handoff", "handoff_envelopes", "state", ["claimed", "start_ambiguous"], ["ready", "consumed", "released"]],
    ["reservation", "autopilot_attempts", "state", ["reserving"], ["admitted", "running", "suspended", "settled", "accepting", "accepted", "publishing", "publish_uncertain", "published", "closed", "failed", "blocked", "cancelled", "conflict", "external"]],
  ];
  it.each(cases)("%s", (kind, table, column, waits, done) => {
    rows();
    for (const value of [...waits, ...done]) insert(table, { [column]: value });
    expect(named().sort()).toEqual(waits.map((s) => `${kind} ${s}`).sort());
    const sql = (db.prepare("SELECT sql FROM sqlite_master WHERE name = ?").get(table) as { sql: string }).sql;
    const check = new RegExp(`CHECK ?\\(${column} IN \\(([^)]*)\\)`).exec(sql);
    if (check) expect([...check[1]!.matchAll(/'([^']+)'/g)].map((m) => m[1]).sort()).toEqual([...waits, ...done].sort());
  });

  it("acceptance runs", () => {
    rows(); insert("autopilot_attempts", { id: "apa", state: "accepting", task_id: "tsk" });
    for (const state of ["preparing", "running", "passed", "failed", "blocked", "cut", "crashed"]) insert("acceptance_runs", { attempt_id: "apa", state });
    expect(outstanding(db, gate).map((o) => [o.kind, o.state, o.taskId])).toEqual([["acceptance", "preparing", "tsk"], ["acceptance", "running", "tsk"]]);
  });
  it("a push or pull request whose result nobody knows", () => {
    rows(); insert("autopilot_attempts", { id: "apa", state: "publishing", task_id: "tsk" }); insert("autopilot_publications", { id: "pub", attempt_id: "apa", state: "publish_uncertain" });
    for (const [kind, outcome, resolved_at] of [["push", null, null], ["create_pr", "unknown", null], ["push", "ok", null], ["push", "rejected", null], ["push", "unknown", AT]]) insert("autopilot_publication_mutations", { publication_id: "pub", kind, outcome, resolved_at });
    expect(named().sort()).toEqual(["mutation create_pr:unknown", "mutation push:sent"]);
  });
  it("a run until it has ended, whatever lease it leaves", () => {
    rows();
    insert("runs", { id: "live", state: "ACTIVE", session_state: "waiting_approval", started_at: AT });
    insert("runs", { id: "legacy", state: "ACTIVE", started_at: AT });
    insert("runs", { id: "over", state: "ENDED_OK", ended_at: AT, lease_token: "left-over" });
    expect(outstanding(db, gate).map((o) => [o.id, o.state])).toEqual([["live", "waiting_approval"], ["legacy", "ACTIVE"]]);
  });
  it("a message or an approval answer on its way", () => {
    rows();
    insert("runs", { id: "live", task_id: "tsk", state: "ACTIVE" }); insert("runs", { id: "over", state: "ENDED_OK", ended_at: AT });
    insert("session_inputs", { id: "msg", session_id: "live", task_id: "tsk", state: "accepted" });
    for (const outcome of ["in_flight", "delivered", "rejected", "unknown"]) insert("session_input_attempts", { message_id: "msg", outcome });
    for (const state of ["pending", "answered", "delivering", "delivered", "delivery_unknown", "expired"]) insert("approvals", { session_id: "live", state });
    insert("approvals", { session_id: "over", state: "delivering" });
    expect(named().sort()).toEqual(["approval delivering", "input in_flight", "run ACTIVE"]);
  });
  it("a tracked call until it returns or fails, oldest first", async () => {
    rows(); const one = gated();
    const call = gate.track("one", async () => { await one.wait; throw new Error("down"); });
    insert("tasks", { state: "RUNNING", updated_at: AT });
    expect(named()).toEqual(["call one", "task RUNNING"]);
    one.finish(); await expect(call).rejects.toThrow("down");
    expect(named()).toEqual(["task RUNNING"]);
  });
});

describe("settling", () => {
  it("closes an idle workspace, once, and only from closing", () => {
    files(); initialize(); gate = new TaskAdmission(db, config.workspace);
    expect(() => settle()).toThrow("invalid admission transition");
    move("close");
    const asked = request();
    expect(settleAdmission(db, gate, asked)).toEqual({ generation: 4, replay: false });
    expect(phase()).toBe("closed");
    // The answer was lost and the operator asks again, while something has since appeared: history, not a new proof.
    void gate.track("late", () => new Promise(() => {}));
    expect(settleAdmission(db, gate, asked)).toEqual({ generation: 4, replay: true });
  });
  it("refuses a generation the operator did not see", () => {
    files(); initialize(); gate = new TaskAdmission(db, config.workspace);
    const stale = request(); move("close");
    expect(() => settleAdmission(db, gate, stale)).toThrow("stale admission request");
    expect(phase()).toBe("closing");
  });
  it("sees a start another connection committed first, and lets none in afterwards", () => {
    files(); initialize(); gate = new TaskAdmission(db, config.workspace);
    const other = new TaskAdmission(peer, config.workspace);
    const id = peer.transaction(() => new TaskStore(peer, other).create({ goal: "g" }, other.capture()).taskId).immediate();
    peer.prepare("UPDATE tasks SET state = 'ROUTING' WHERE id = ?").run(id);
    move("close");
    expect(refusal()).toEqual(["task ROUTING"]);
    db.prepare("UPDATE tasks SET state = 'WAITING_INPUT' WHERE id = ?").run(id);
    settle();
    expect(gate.capture()).toBeNull();
  });
});

describe.each([true, false])("a running session (Harness=%s)", (harness) => {
  it("keeps running after a close, holds the close open, and is named", async () => {
    await boot({ harness }); gate = new TaskAdmission(db, config.workspace);
    const id = db.transaction(() => built!.tasks.create({ goal: "work [FAKE:APPROVAL]" }, gate.capture()).taskId).immediate();
    expect((await post(`/api/tasks/${id}/start`)).statusCode).toBe(200);
    await until(() => peer.prepare("SELECT 1 FROM runs WHERE task_id = ? AND ended_at IS NULL").get(id) !== undefined && !harness || !!peer.prepare("SELECT 1 FROM approvals WHERE state = 'pending'").get(), "the session to wait");
    move("close");
    const waiting = refusal();
    expect(waiting).toEqual(expect.arrayContaining([expect.stringMatching(/^run /), expect.stringMatching(/^attempt /)]));
    expect((await status()).outstanding.every((o) => o.taskId === id && !Number.isNaN(Date.parse(o.since)))).toBe(true);
    expect(peer.prepare("SELECT 1 FROM runs WHERE task_id = ? AND ended_at IS NULL").get(id)).toBeDefined(); // nothing stopped it
    // Only the operator ends it. Then the workspace can close.
    expect((await post(`/api/tasks/${id}/cancel`)).statusCode).toBeLessThan(300);
    await until(async () => (await status()).canSettle, "the session to end");
    settle();
    expect(phase()).toBe("closed");
  });
});

describe("a call that has no row", () => {
  const catalog = (wait: Promise<void>): CatalogSource => ({ name: "one" as CatalogSource["name"], collect: async () => { await wait; return []; } });

  it("an admitted request, until its handler is done", async () => {
    const out = gated(); await boot({ deps: { modelCatalogSources: [catalog(out.wait)] } });
    const answer = post("/api/models/refresh").then((r) => r.statusCode);
    await until(async () => (await waitsFor()).length > 0, "the refresh to be out");
    move("close");
    expect(await status()).toMatchObject({ phase: "closing", canSettle: false, outstanding: [{ kind: "call", state: "POST /api/models/refresh", taskId: null }] });
    out.finish(); expect(await answer).toBe(200);
    expect(await status()).toMatchObject({ canSettle: true, outstanding: [] });
  });
  it("a refused request is not waited for", async () => {
    await boot(); move("close");
    expect((await post(`/api/assistants/${A}/sync`)).statusCode).toBe(409);
    expect((await status()).outstanding).toEqual([]);
  });
  it("a quota probe of the tick", async () => {
    const out = gated(); await boot({ deps: { quotaProbeFn: async () => { await out.wait; return { status: "ok", buckets: [] }; } } });
    const tick = built!.scheduler.tick();
    await until(async () => (await waitsFor()).length > 0, "the probe to be out");
    move("close");
    expect(await waitsFor()).toEqual(["call quota probe"]);
    out.finish(); await tick;
    expect((await status()).canSettle).toBe(true);
  });
  it("a task shadow", async () => {
    const out = gated(); vi.stubEnv("AOS_OLLAMA_TASK_SHADOW", "1");
    vi.stubGlobal("fetch", async () => { await out.wait; throw new Error("down"); });
    await boot(); gate = new TaskAdmission(db, config.workspace);
    db.transaction(() => built!.tasks.create({ goal: "תכתוב לי סיכום קצר של המסמך" }, gate.capture())).immediate();
    await until(async () => (await waitsFor()).length > 0, "the shadow to be out");
    expect(await waitsFor()).toEqual(["call task shadow"]);
    out.finish(); await until(async () => !(await waitsFor()).length, "the shadow to return");
  });
  it("the daily job", async () => {
    await boot(); gate = new TaskAdmission(db, config.workspace); const out = gated();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }); vi.setSystemTime(new Date("2030-01-01T06:59:59"));
    const stop = scheduleDailyJobs(7, built!.registry, { archive: () => 0 } as unknown as EventRetention, undefined, { refresh: async () => { await out.wait; return []; } }, undefined, gate);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(named()).toEqual(["call daily job"]);
    out.finish(); for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    expect(named()).toEqual([]); stop();
  });
});

describe("GET /api/admission", () => {
  it("reads and never writes, in every phase", async () => {
    await boot(); gate = new TaskAdmission(db, config.workspace);
    const seen: unknown[] = [];
    const look = async () => { const before = db.prepare("SELECT total_changes() AS n").get(); const s = await status(); expect(db.prepare("SELECT total_changes() AS n").get()).toEqual(before); seen.push([s.phase, s.generation, s.canSettle]); return s; };
    const open = await look(); move("close"); const closing = await look(); settle(); await look();
    expect(seen).toEqual([["open", 2, false], ["closing", 3, true], ["closed", 4, false]]);
    expect(closing.epoch).toBe(open.epoch);
    expect(Date.parse(closing.since!)).toBeGreaterThanOrEqual(Date.parse(open.since!));
  });
  it("needs a credential", async () => {
    await boot();
    expect((await built!.app.inject({ method: "GET", url: "/api/admission" })).statusCode).toBe(401);
  });
  it("says unknown, and never open, when the state is missing or damaged", async () => {
    await boot();
    peer.prepare("UPDATE workspace_admission SET snapshot = '{}'").run();
    expect(await status()).toMatchObject({ phase: "unknown", epoch: null, generation: null, prior: null, since: null, outstanding: [], canSettle: false, deadline: null, needsOperator: false });
    peer.exec("DELETE FROM workspace_admission; DELETE FROM admission_audit");
    expect(await status()).toMatchObject({ phase: "unknown", canSettle: false });
    expect(admissionStatus(db, "another", new TaskAdmission(db, "another"))).toMatchObject({ phase: "unknown" });
  });
  it("does not exist in the unguarded composition", async () => {
    await boot({ guarded: false });
    expect((await built!.app.inject({ method: "GET", url: "/api/admission", headers: headers() })).statusCode).toBe(404);
  });
});
