/**
 * Agentic OS Phase 1, slice C2b-3: what a restart, the tick and the lease sweep do with work that was reserved
 * before the workspace was closed. They may record what happened and give claims back. They start nothing again.
 *
 * A crash is a step that never returns, then a second server over the same database file. `peer` is the custodian.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AssistantId } from "@agent-plane/core";
import { loadConfig, type ResolvedConfig } from "../src/config.js";
import { openDb, type Db } from "../src/db/index.js";
import { readAdmission, recordAdmission } from "../src/db/workspace-admission.js";
import { configureExitProofs, stopExitWatches } from "../src/modules/attempts.js";
import { FakeExitEvidence, setExitEvidence } from "../src/modules/exit-evidence.js";
import { Scheduler, type SchedulerDeps } from "../src/modules/scheduler.js";
import { TaskAdmission } from "../src/modules/task-admission.js";
import { buildGuardedServer, buildServer, type BuiltServer } from "../src/server.js";

const A = "fake-a" as AssistantId; const C = "fake-c" as AssistantId;
const T0 = Date.parse("2030-01-01T00:00:00Z");
let instant = T0;
const now = () => new Date(instant);
let home = ""; let peer: Db; let config: ResolvedConfig;
let db: Db; let built: BuiltServer; let admission: TaskAdmission;
let planes: { db: Db; built: BuiltServer }[] = [];
let errors: unknown[] = [];
let operations = 0;
const never = () => new Promise<never>(() => {});

function move(action: "close" | "settle" | "reopen") {
  recordAdmission(peer, { workspace: config.workspace, operation: `op-${++operations}`, actor: "operator", reason: "maintenance", action, expected: readAdmission(peer, config.workspace) });
}
const hold = () => { move("close"); move("settle"); };
const cycle = () => { hold(); move("reopen"); };
const reopen = () => { if (readAdmission(peer, config.workspace).phase !== "open") move("reopen"); };
const races = [["held", hold], ["closed and reopened", cycle]] as const;

/** One process over the database file. The first one also initializes the workspace. */
async function plane(guarded = true) {
  db = openDb(config.dbPath);
  admission = new TaskAdmission(db, config.workspace);
  built = (guarded ? buildGuardedServer : buildServer)({ config, db, now });
  planes.push({ db, built });
  built.registry.init();
  await built.registry.syncAll();
  if (config.accounts?.enforce) for (const id of [A, C]) Object.defineProperty(built.registry.adapter(id), "scopedSpawn", { value: true });
  setExitEvidence(db, new FakeExitEvidence());
  configureExitProofs(db, { watchMs: 5 });
}
async function boot(opts: { harness?: boolean; guarded?: boolean; initialize?: boolean; accounts?: boolean } = {}) {
  home = mkdtempSync(join(tmpdir(), "admission-recovery-"));
  config = loadConfig({ AGENT_PLANE_HOME: home });
  config.assistants = { [A]: { provider: "fake" }, ...(opts.accounts ? { [C]: { provider: "fake" } } : {}) };
  config.execution.harnessModes.single = opts.harness ?? true;
  config.scheduler = { ...config.scheduler, enabled: true, resources: { slot: 1 } };
  if (opts.accounts) {
    config.accounts = { enforce: true, defaultLimit: null, maxInheritedKeys: 3,
      groups: { acct: { provider: "fake", limit: 2, members: [{ assistant: A, runAs: "plane" }, { assistant: C, runAs: "plane" }] } } };
  }
  peer = openDb(config.dbPath);
  if (opts.initialize ?? true) {
    recordAdmission(peer, { workspace: config.workspace, operation: `op-${++operations}`, actor: "operator", reason: "fixture", action: "initialize", prior: "open", expected: null });
    move("reopen");
  }
  await plane(opts.guarded);
}
/** The entry's boot order (`index.ts`), on a new server over the same file. Returns the new provider's start calls. */
async function restart(guarded = true) {
  built.scheduler.stop();
  await plane(guarded);
  const provider = vi.spyOn(built.registry.adapter(A), "start");
  built.holdBoot();
  await built.orchestrator.reconcileOnBoot();
  await built.scheduler.reconcileOnBoot();
  built.releaseBoot();
  await drain();
  return provider;
}
function scheduler(deps: Partial<SchedulerDeps> = {}) {
  built.scheduler.stop();
  return new Scheduler({ db, config, tasks: built.tasks, orchestrator: built.orchestrator, bus: built.bus, now, onError: (e) => { errors.push(e); }, ...(deps.admission === undefined && "admission" in deps ? {} : { admission }), ...deps });
}
/** A task that waits for the one unit of `slot`. */
function waiting(s: Scheduler, goal = "do the work") {
  const ticket = admission.capture();
  const id = db.transaction(() => built.tasks.create({ goal }, ticket).taskId).immediate();
  s.attach(id, { kind: "resource", resource: "slot", units: 1, notBefore: now().toISOString() }, ticket);
  return id;
}
const live = () => peer.prepare("SELECT task_id FROM resource_claims WHERE released_at IS NULL").all();
const dispatches = (id: string) => peer.prepare("SELECT phase, reason FROM dispatches WHERE task_id = ? ORDER BY created_at, rowid").all(id) as { phase: string; reason: string | null }[];
const attempts = (id: string) => peer.prepare("SELECT state, exit_proof, reason FROM execution_attempts WHERE task_id = ? ORDER BY created_at, rowid").all(id) as { state: string; exit_proof: string | null; reason: string | null }[];
const task = (id: string) => built.tasks.get(id)!;
async function drain() { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); }
async function until(what: () => boolean, label: string) {
  for (let i = 0; i < 1500; i++) { if (what()) return; await new Promise((r) => setTimeout(r, 2)); }
  throw new Error(`timed out waiting for ${label}`);
}

const stages = ["reserved", "routed", "materialized", "start_attempted"] as const;
/** Runs a new task up to `stage`, where the process stops for good. */
async function crashAt(stage: (typeof stages)[number] | "entered") {
  let reached = false;
  const stop = () => { reached = true; return never(); };
  if (stage === "entered") vi.spyOn(built.registry.adapter(A), "start").mockImplementation(stop);
  const s = scheduler({ boundary: async (at) => { if (at === stage) await stop(); } });
  const id = waiting(s);
  void s.runNow(id, undefined, false, admission.capture());
  await until(() => reached, `the crash at ${stage}`);
  s.stop();
  return id;
}

afterEach(async () => {
  const unexpected = errors; errors = [];
  for (const p of planes) { p.built.scheduler.stop(); await p.built.app.close(); if (p.db.open) { stopExitWatches(p.db); } }
  // A crashed step is still pending on the old connection; closing it last keeps its queries off a closed file.
  for (const p of planes) if (p.db.open) p.db.close();
  planes = [];
  if (peer?.open) peer.close();
  if (home) rmSync(home, { recursive: true, force: true });
  vi.restoreAllMocks();
  instant = T0;
  expect(unexpected.map((e) => (e instanceof Error ? e.message : String(e)))).toEqual([]);
});

describe.each([true, false])("a restart after a crash before provider entry (Harness=%s)", (harness) => {
  describe.each(stages)("at `%s`", (stage) => {
    it.each(races)("with the workspace %s parks the task, frees its slot and starts nothing", async (_name, change) => {
      await boot({ harness });
      const id = await crashAt(stage);
      expect(live()).toHaveLength(stage === "reserved" ? 0 : 1); // the slot is taken with the route
      change();
      for (let round = 0; round < 2; round++) { // a second restart finds nothing left to do
        const provider = await restart();
        expect(task(id)).toMatchObject({ state: "WAITING_INPUT", pause_kind: "harness_error" });
        expect(dispatches(id)).toEqual([{ phase: "reparked", reason: "admission_blocked" }]);
        for (const a of attempts(id)) expect(a).toMatchObject({ state: "dropped", exit_proof: "never_entered", reason: "admission_blocked" });
        expect(live()).toEqual([]);
        expect(provider).not.toHaveBeenCalled();
      }
      // It stays parked for an operator after the reopen, and runs once they ask.
      reopen();
      const provider = await restart();
      await built.scheduler.tick(); await drain();
      expect(dispatches(id)).toHaveLength(1);
      expect(provider).not.toHaveBeenCalled();
      const ticket = admission.capture();
      built.scheduler.attach(id, { kind: "time", notBefore: now().toISOString() }, ticket);
      expect(await built.scheduler.runNow(id, undefined, false, ticket)).toMatchObject({ outcome: "dispatched" });
      await until(() => task(id).state === "COMPLETED", "the task to run");
      expect(provider).toHaveBeenCalledTimes(1);
    });
  });

  it.each(races)("one that had entered the provider is never entered again when the workspace is %s", async (_name, change) => {
    await boot({ harness });
    const id = await crashAt("entered");
    change();
    const provider = await restart();
    reopen();
    await built.scheduler.tick(); await drain();
    instant += 10 * 60_000;
    await built.scheduler.tick(); await drain();
    expect(provider).not.toHaveBeenCalled();
    expect(attempts(id)).toHaveLength(1);
    expect(dispatches(id)).toHaveLength(1);
    // A legacy start that may have reached the provider has no evidence either way: it waits for an operator's cancel.
    expect(task(id).state).toBe(harness ? "FAILED" : "ROUTING");
    if (harness) return;
    await built.scheduler.cancel(id);
    expect(task(id).state).toBe("CANCELLED");
  });
});

describe("a restart that must not park", () => {
  it("continues a reservation whose generation is still the current one", async () => {
    await boot();
    const id = await crashAt("routed");
    const provider = await restart();
    await until(() => task(id).state === "COMPLETED", "the recovered dispatch to run");
    expect(provider).toHaveBeenCalledTimes(1);
    expect(dispatches(id)).toEqual([{ phase: "started", reason: null }]);
  });

  it("starts nothing and parks nothing while the admission state cannot be read", async () => {
    await boot();
    const id = await crashAt("routed");
    peer.prepare("DELETE FROM workspace_admission").run(); // the history no longer has its snapshot
    const provider = await restart();
    await built.scheduler.tick(); await drain();
    expect(provider).not.toHaveBeenCalled();
    expect(dispatches(id)).toEqual([{ phase: "reserved", reason: null }]);
    expect(live()).toHaveLength(1);
  });

  it("leaves the unguarded composition as it was, whatever the workspace says", async () => {
    await boot();
    const id = await crashAt("routed");
    hold();
    const provider = await restart(false);
    await until(() => task(id).state === "COMPLETED", "the recovered dispatch to run");
    expect(provider).toHaveBeenCalledTimes(1);
  });
});

describe("the tick", () => {
  it.each(races)("frees the slot of a reservation stopped by a workspace that was %s, for the next task in line", async (_name, change) => {
    await boot();
    let armed = true;
    const s = scheduler({ boundary: async (at) => { if (armed && at === "routed") { armed = false; change(); } } });
    const provider = vi.spyOn(built.registry.adapter(A), "start");
    const first = waiting(s, "first");
    await s.runNow(first, undefined, false, admission.capture());
    expect(dispatches(first)).toMatchObject([{ phase: "reserved" }]);
    expect(live()).toHaveLength(1);
    await s.tick(); await drain();
    expect(task(first)).toMatchObject({ state: "WAITING_INPUT", pause_kind: "harness_error" });
    expect(live()).toEqual([]);
    expect(provider).not.toHaveBeenCalled();
    reopen();
    const second = waiting(s, "second");
    await s.tick();
    await until(() => task(second).state === "COMPLETED", "the next task to get the slot");
    expect(dispatches(first)).toHaveLength(1);
    s.stop();
  });

  it("leaves alone a start that is still being driven", async () => {
    await boot();
    let go: () => void = () => {};
    const s = scheduler({ boundary: async (at) => { if (at === "routed") await new Promise<void>((r) => { go = r; }); } });
    const id = waiting(s);
    const running = s.runNow(id, undefined, false, admission.capture());
    await until(() => peer.prepare("SELECT 1 FROM dispatches WHERE routing_decision_id IS NOT NULL").get() !== undefined, "the route");
    hold();
    await s.tick();
    expect(dispatches(id)).toMatchObject([{ phase: "reserved" }]);
    go(); await running;
    await s.tick();
    expect(dispatches(id)).toMatchObject([{ phase: "reparked" }]);
    s.stop();
  });
});

describe("a parallel group", () => {
  it.each(races)("does not requeue a candidate that was granted before the workspace was %s", async (_name, change) => {
    await boot({ accounts: true });
    const id = db.transaction(() => built.tasks.create({ goal: "compare" }, admission.capture()).taskId).immediate();
    built.tasks.setMode(id, "compare");
    built.tasks.transition(id, "ROUTING");
    db.transaction(() => {
      built.scheduler.admitStart(id, admission.capture());
      built.scheduler.openGroup(id, [A, C].map((assistantId) => ({ assistantId, path: "harness" as const, plan: { mode: "compare" as const, share: 2, worktree: null, routingDecisionRef: null } })));
    }).immediate();
    expect(attempts(id).map((a) => a.state)).toEqual(["held", "held"]);
    change();
    const provider = await restart();
    expect(attempts(id).map((a) => [a.state, a.exit_proof, a.reason])).toEqual([1, 2].map(() => ["dropped", "never_entered", expect.stringContaining("admission_blocked")]));
    expect(task(id)).toMatchObject({ state: "WAITING_INPUT" });
    expect(live()).toEqual([]);
    expect(provider).not.toHaveBeenCalled();
  });
});

describe("the lease sweep", () => {
  it("settles a session whose runner is gone under a hold, and starts no successor, then or after the reopen", async () => {
    await boot();
    const id = await crashAt("entered");
    hold();
    const s = scheduler();
    peer.prepare("UPDATE runs SET lease_expires_at = '2020-01-01T00:00:00.000Z' WHERE lease_token IS NOT NULL").run(); // its runner stopped renewing
    vi.useFakeTimers({ toFake: ["setInterval"] });
    await plane(); // its sweep is the only one on this clock
    const provider = vi.spyOn(built.registry.adapter(A), "start");
    await vi.advanceTimersByTimeAsync(60_000);
    vi.useRealTimers();
    await until(() => peer.prepare("SELECT 1 FROM execution_results").get() !== undefined, "the sweep to settle the session");
    reopen();
    await s.tick(); await drain();
    expect(provider).not.toHaveBeenCalled();
    expect(dispatches(id)).toHaveLength(1);
    expect(attempts(id)).toHaveLength(1);
    s.stop();
  });
});
