/**
 * qcq-04b part 2c-2 (review packet 2.8.1, 2.8.2, 2.13): the boot side of account enforcement, with
 * enforcement on through the test seam of packet 2.12 (`config.accounts` set directly).
 *
 *  - a held attempt bound to a `start_attempted` dispatch with no session never ran the commit, so
 *    boot re-parks it `start_not_entered` at once, on either path, without spending a wake;
 *  - queued attempts resolve their account again from the live declaration;
 *  - the launch barrier is closed until boot recovery ends: the commit refuses `boot_barrier`
 *    while it is closed, and it opens before reserved dispatches continue.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AssistantId } from "@agent-plane/core";
import { credentialPath, readCredential } from "../src/auth/credential-file.js";
import { loadConfig, type ResolvedConfig } from "../src/config.js";
import { openDb, type Db } from "../src/db/index.js";
import { AttemptStore, configureExitProofs, enterProvider, stopExitWatches } from "../src/modules/attempts.js";
import { FakeExitEvidence, setExitEvidence } from "../src/modules/exit-evidence.js";
import { Scheduler } from "../src/modules/scheduler.js";
import { buildServer, type BuiltServer } from "../src/server.js";

let home: string; let db: Db; let config: ResolvedConfig; let built: BuiltServer;
let errors: unknown[] = [];
let firstId = ""; let openGate = () => {};
let instant = Date.parse("2030-01-01T00:00:00Z");
const now = () => new Date(instant);
const A = "fake-a" as AssistantId; const B = "fake-b" as AssistantId;
const WORK = "do the work";

async function boot(opts: { harness?: boolean; enforce?: boolean; limit?: number; resources?: Record<string, number> } = {}) {
  home = mkdtempSync(join(tmpdir(), "qcq-04b-boot-"));
  config = loadConfig({ AGENT_PLANE_HOME: home });
  config.assistants = { [A]: { provider: "fake" }, [B]: { provider: "fake" } };
  config.scheduler = { ...config.scheduler, enabled: true, resources: opts.resources ?? {} };
  config.execution.harnessModes.single = opts.harness ?? true;
  config.accounts = { enforce: opts.enforce ?? true, defaultLimit: null, maxInheritedKeys: 3,
    groups: { acct: { provider: "fake", limit: opts.limit ?? 1, members: [{ assistant: A, runAs: "plane" }, { assistant: B, runAs: "plane" }] } } };
  db = openDb(config.dbPath); built = buildServer({ config, db, now });
  built.registry.init(); await built.registry.syncAll();
  for (const id of [A, B]) Object.defineProperty(built.registry.adapter(id), "scopedSpawn", { value: true });
  setExitEvidence(db, new FakeExitEvidence());
  configureExitProofs(db, { watchMs: 5 });
}
/** The test's scheduler, with the server's own one stopped so that only this one hears a release. */
const scheduler = (boundary?: (phase: string, d: { task_id: string }) => Promise<void>) =>
  (built.scheduler.stop(), new Scheduler({ db, config, tasks: built.tasks, orchestrator: built.orchestrator, bus: built.bus, now, boundary: boundary as never, onError: (e) => { errors.push(e); } }));
function waiting(s: Scheduler, resource?: string, goal = WORK) {
  const t = built.tasks.create({ goal }).taskId;
  s.attach(t, resource ? { kind: "resource", resource, reason: "needs a slot" } : { kind: "time", notBefore: now().toISOString(), reason: "go" });
  instant += 1;
  return t;
}
const live = (resource: string) => db.prepare("SELECT task_id, attempt_id FROM resource_claims WHERE resource = ? AND released_at IS NULL ORDER BY claim_id").all(resource) as { task_id: string; attempt_id: string }[];
type Attempt = { attempt_id: string; state: string; routing_decision_id: number | null; dispatch_id: string | null; account_key: string | null; account_config_hash: string | null; queue_key: string; exit_proof: string | null; reason: string | null };
const attemptsOf = (taskId: string) => db.prepare("SELECT * FROM execution_attempts WHERE task_id = ? ORDER BY created_at, rowid").all(taskId) as Attempt[];
const waits = (taskId: string) => db.prepare("SELECT generation, kind, reason, auto_wakes, resource, resource_units, resource_queued_at FROM wait_conditions WHERE task_id = ? ORDER BY generation").all(taskId) as { generation: number; kind: string; reason: string | null; auto_wakes: number; resource: string | null; resource_units: number | null; resource_queued_at: string | null }[];
const reparks = (taskId: string) => db.prepare("SELECT payload FROM scheduler_events WHERE task_id = ? AND type = 'dispatch.reparked'").all(taskId).map((r) => JSON.parse((r as { payload: string }).payload) as Record<string, unknown>);
async function drain() { for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r)); }
async function until(what: () => boolean, label: string) {
  for (let i = 0; i < 400; i++) { if (what()) return; await new Promise((r) => setImmediate(r)); }
  throw new Error(`timed out waiting for ${label}`);
}

afterEach(async () => {
  // The crashed process's runner never resumes in real life; here the stub is let go, and the old
  // runner meets a dispatch the recovered scheduler already owns or runs (both guards stop it).
  openGate(); openGate = () => {}; await drain();
  const unexpected = errors.filter((e) => !/Dispatch (cancelled or )?no longer owns task|already has an active run|without a live resource claim/.test(e instanceof Error ? e.message : String(e))); errors = [];
  expect(unexpected.map((e) => (e instanceof Error ? e.message : String(e)))).toEqual([]);
  if (built) { await built.orchestrator.shutdown(); await built.app.close(); }
  if (db?.open) { stopExitWatches(db); db.close(); }
  if (home) rmSync(home, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("boot re-parks a start that never entered a provider (packet 2.8.2, 2.13)", () => {
  it("keeps the route and queue_key of an account attempt, releases its claims, spends no wake, and G grants it again", async () => {
    await boot();
    const s = scheduler(async (phase) => { if (phase === "start_attempted") throw new Error("crash"); });
    const id = waiting(s);
    const start = vi.spyOn(built.registry.adapter(A), "start");
    await s.tick(); await drain();
    await until(() => attemptsOf(id)[0]?.state === "held" && s.dispatches(id)[0]?.phase === "start_attempted", "the crash after the mark");
    errors = errors.filter((e) => !/crash/.test(e instanceof Error ? e.message : String(e)));
    const before = attemptsOf(id)[0]!;
    expect(live("account:acct").map((c) => c.task_id)).toEqual([id]);

    await built.orchestrator.reconcileOnBoot();
    const recovered = scheduler(); recovered.holdBoot();
    await recovered.reconcileOnBoot();
    // Re-parked in place: the attempt is the one that was granted, queued again with its route and key, bound to nothing.
    expect(attemptsOf(id)[0]).toMatchObject({ attempt_id: before.attempt_id, queue_key: before.queue_key, routing_decision_id: before.routing_decision_id, account_key: "account:acct" });
    expect(reparks(id)).toEqual([expect.objectContaining({ reason: "start_not_entered", autoWakes: 0 })]);
    expect(recovered.dispatches(id)[0]).toMatchObject({ phase: "reparked", reason: "start_not_entered" });
    // The pass of the same boot granted it again through a fresh dispatch, and it ran once.
    await until(() => built.tasks.get(id)?.state === "COMPLETED", "the granted start to run");
    expect(start).toHaveBeenCalledTimes(1);
    expect(attemptsOf(id)).toEqual([expect.objectContaining({ attempt_id: before.attempt_id, state: "settled" })]);
    expect(recovered.dispatches(id)).toHaveLength(2);
    await until(() => live("account:acct").length === 0, "the claim to be released");
  });

  it("drops an attempt with no requirement and re-parks it as a time wait, no wake spent", async () => {
    await boot({ enforce: false });
    const s = scheduler(async (phase) => { if (phase === "start_attempted") throw new Error("crash"); });
    const id = waiting(s);
    await s.tick(); await drain();
    await until(() => s.dispatches(id)[0]?.phase === "start_attempted", "the crash after the mark");
    errors = errors.filter((e) => !/crash/.test(e instanceof Error ? e.message : String(e)));
    await built.orchestrator.reconcileOnBoot();
    const recovered = scheduler(); recovered.holdBoot();
    // The wait is due at once, so the same boot's tick starts the task again; stop at the re-park record.
    await recovered.reconcileOnBoot();
    expect(reparks(id)).toEqual([expect.objectContaining({ reason: "start_not_entered", autoWakes: 0 })]);
    // The wait row itself, not only the event, carries no spent wake.
    expect(waits(id).filter((w) => w.reason === "start_not_entered")).toEqual([expect.objectContaining({ kind: "time", auto_wakes: 0 })]);
    expect(attemptsOf(id)[0]).toMatchObject({ state: "dropped", exit_proof: "never_entered" });
    await until(() => built.tasks.get(id)?.state === "COMPLETED", "the next wake to start it once");
  });
});

describe("boot resolves a queued attempt's account again (packet 2.8.2 step 3)", () => {
  /** A first start holds the account at an approval; a second routes, finds it full and waits queued. */
  async function queuedBehind(opts: { resources?: Record<string, number>; resource?: string; limit?: number } = {}) {
    await boot({ resources: opts.resources, limit: opts.limit });
    // The first holds the account after R and never gets further in this process (a crash there). The
    // recovered scheduler has no gate: its boot continues the first's reserved dispatch.
    const s = scheduler(async (phase, d) => { if (phase === "routed" && d.task_id === firstId) await new Promise<void>((r) => { openGate = r; }); });
    const first = waiting(s, opts.resource); firstId = first;
    await s.tick(); await drain();
    await until(() => live("account:acct").some((c) => c.task_id === first), "the first claim");
    const second = waiting(s, opts.resource);
    await s.tick(); await drain();
    await until(() => attemptsOf(second)[0]?.routing_decision_id != null && built.tasks.get(second)?.state === "WAITING_RESOURCE", "the second to wait queued");
    const queued = attemptsOf(second)[0]!;
    expect(queued).toMatchObject({ state: "queued", account_key: "account:acct" });
    return { s, first, second, queued, generation: s.condition(second)!.generation };
  }

  it("keeps an unchanged account untouched: the same attempt, hash and wait, granted when the first finishes", async () => {
    const { second, queued, generation } = await queuedBehind();
    const recovered = scheduler(); recovered.holdBoot(); await recovered.reconcileOnBoot();
    // The first's recovered start ran and released the account within the boot; the pass granted the waiter.
    await until(() => built.tasks.get(second)?.state === "COMPLETED", "the waiter to run");
    expect(attemptsOf(second)).toEqual([expect.objectContaining({ attempt_id: queued.attempt_id, state: "settled", account_config_hash: queued.account_config_hash, queue_key: queued.queue_key })]);
    expect(recovered.condition(second)).toMatchObject({ generation, consumedBy: "grant" });
    expect(waits(second).filter((w) => /boot/.test(w.reason ?? ""))).toEqual([]);
  });

  it("refreshes the stored hash when only the limit changed, and the attempt keeps its place", async () => {
    const { second, queued, generation } = await queuedBehind();
    config.accounts!.groups.acct!.limit = 2;
    const recovered = scheduler(); recovered.holdBoot(); await recovered.reconcileOnBoot();
    expect(queued.account_config_hash).toMatch(/:1$/);
    // The raised limit also admits it: the same attempt is granted by the pass of the boot.
    await until(() => live("account:acct").some((c) => c.task_id === second), "the raised limit to admit it");
    expect(attemptsOf(second)[0]).toMatchObject({ attempt_id: queued.attempt_id, account_config_hash: expect.stringMatching(/:2$/) });
    expect(recovered.condition(second)).toMatchObject({ generation, consumedBy: "grant" });
  });

  it("re-routes a regrouped account on a time wait, with no wake spent", async () => {
    const { second, queued } = await queuedBehind();
    config.accounts!.groups.acct!.members = [{ assistant: B, runAs: "plane" }]; // A leaves its group
    const recovered = scheduler(); recovered.holdBoot(); await recovered.reconcileOnBoot();
    expect(attemptsOf(second)[0]).toMatchObject({ attempt_id: queued.attempt_id, state: "dropped" });
    expect(attemptsOf(second)[0]!.reason).toMatch(/account_changed/);
    // Parked to route again as a time wait, no wake spent; the boot's own tick then wakes it, and A has no account now.
    expect(waits(second).filter((w) => w.reason === "boot: account_changed")).toEqual([expect.objectContaining({ kind: "time", auto_wakes: 0 })]);
    await until(() => built.tasks.get(second)?.state === "COMPLETED", "the re-routed start to run");
    expect(attemptsOf(second).at(-1)).toMatchObject({ account_key: null, state: "settled" });
  });

  it("keeps a pool requirement and its age when the account changed", async () => {
    const { s, second, queued } = await queuedBehind({ resources: { gpu: 2 }, resource: "gpu" });
    const before = s.condition(second)!;
    config.accounts!.groups.acct!.members = [{ assistant: B, runAs: "plane" }];
    const recovered = scheduler(); recovered.holdBoot(); await recovered.reconcileOnBoot();
    expect(attemptsOf(second)[0]).toMatchObject({ attempt_id: queued.attempt_id, state: "dropped" });
    expect(waits(second).filter((w) => w.reason === "boot: account_changed")).toEqual([expect.objectContaining({ kind: "resource", resource: "gpu", resource_units: 1, auto_wakes: 0, resource_queued_at: before.resourceQueuedAt })]);
    await until(() => built.tasks.get(second)?.state === "COMPLETED", "the re-routed start to run");
  });

  it("re-routes a queued account attempt when enforcement was turned off", async () => {
    const { second } = await queuedBehind();
    config.accounts!.enforce = false;
    const recovered = scheduler(); recovered.holdBoot(); await recovered.reconcileOnBoot();
    expect(attemptsOf(second)[0]).toMatchObject({ state: "dropped" });
    expect(waits(second).filter((w) => w.reason === "boot: account_changed")).toEqual([expect.objectContaining({ kind: "time", auto_wakes: 0 })]);
    await until(() => built.tasks.get(second)?.state === "COMPLETED", "the re-routed start to run");
  });

  it("holds a legacy attempt that now needs an account for the operator", async () => {
    const { second, queued } = await queuedBehind();
    // It queued on the legacy path under no account (no declaration then); the declaration now covers it.
    db.prepare("UPDATE execution_attempts SET execution_path = 'legacy', account_key = NULL, account_config_hash = NULL, account_source = 'none' WHERE attempt_id = ?").run(queued.attempt_id);
    const recovered = scheduler(); recovered.holdBoot(); await recovered.reconcileOnBoot();
    expect(attemptsOf(second)[0]!.reason).toMatch(/account_requires_harness/);
    expect(built.tasks.get(second)).toMatchObject({ state: "WAITING_INPUT", pause_kind: "intervention_required" });
  });
});

describe("the launch barrier (packet 2.8.1)", () => {
  /** A held legacy dispatch at `start_attempted`, ready for the provider-entry commit. */
  function startAttempted(taskId: string, dispatchId: string) {
    const at = new Date(instant).toISOString();
    db.prepare("INSERT INTO wait_conditions (task_id, generation, state, kind, not_before, created_by, created_at, reason) VALUES (?, 1, 'consumed', 'time', ?, 'user', ?, 'r')").run(taskId, at, at);
    db.prepare("INSERT INTO dispatches (dispatch_id, task_id, condition_generation, origin, execution_path, phase, created_at, updated_at) VALUES (?, ?, 1, 'wake', 'legacy', 'start_attempted', ?, ?)").run(dispatchId, taskId, at, at);
    return new AttemptStore(db, now).createHeld({ taskId, kind: "dispatch", path: "legacy", dispatchId, slot: 0, runAs: "plane" });
  }

  it("refuses the commit while it is closed, and admits the same start once boot recovery has opened it", async () => {
    await boot({ enforce: false, harness: false });
    const s = scheduler(); s.holdBoot();
    const id = built.tasks.create({ goal: WORK }).taskId;
    const a = startAttempted(id, "d_barrier");
    expect(enterProvider(db, { dispatchId: "d_barrier", path: "legacy" })).toMatchObject({ ok: false, kind: "refused", reason: "boot_barrier" });
    expect(new AttemptStore(db, now).get(a.attempt_id)).toMatchObject({ state: "dropped", exit_proof: "never_entered" });

    await s.reconcileOnBoot();
    const id2 = built.tasks.create({ goal: WORK }).taskId;
    const b = startAttempted(id2, "d_open");
    expect(enterProvider(db, { dispatchId: "d_open", path: "legacy" })).toMatchObject({ ok: true });
    expect(new AttemptStore(db, now).get(b.attempt_id)).toMatchObject({ state: "starting" });
  });

  it("opens before a reserved dispatch continues, so recovery's own start enters its provider", async () => {
    await boot();
    const s = scheduler(async (phase) => { if (phase === "reserved") throw new Error("crash"); });
    const id = waiting(s);
    await s.tick(); await drain();
    await until(() => s.dispatches(id)[0]?.phase === "reserved", "the crash after W");
    errors = errors.filter((e) => !/crash/.test(e instanceof Error ? e.message : String(e)));
    const start = vi.spyOn(built.registry.adapter(A), "start");
    await built.orchestrator.reconcileOnBoot();
    const recovered = scheduler(); recovered.holdBoot();
    await recovered.reconcileOnBoot();
    await until(() => built.tasks.get(id)?.state === "COMPLETED", "the continued dispatch to run");
    expect(start).toHaveBeenCalledTimes(1);
    expect(attemptsOf(id)[0]!.reason ?? "").not.toMatch(/boot_barrier/);
    expect(attemptsOf(id)).toEqual([expect.objectContaining({ state: "settled" })]);
  });
});

describe("a granted start whose account changed while the plane was down (PR #310 review, F1)", () => {
  /** A start granted by R that never got further: it crashed at the `routed` boundary with its attempt `held`. */
  async function crashedAfterGrant(opts: { harness: boolean; enforce: boolean }) {
    await boot(opts);
    const s = scheduler(async (phase) => { if (phase === "routed") throw new Error("crash"); });
    const id = waiting(s);
    await s.tick(); await drain();
    await until(() => attemptsOf(id)[0]?.state === "held" && s.dispatches(id)[0]?.phase === "reserved", "the crash after R");
    errors = errors.filter((e) => !/crash/.test(e instanceof Error ? e.message : String(e)));
    await built.orchestrator.reconcileOnBoot();
    return id;
  }

  it("legacy: a held start whose account now needs the Harness is held for the operator, not left ROUTING", async () => {
    const id = await crashedAfterGrant({ harness: false, enforce: false });
    const start = vi.spyOn(built.registry.adapter(A), "start");
    config.accounts!.enforce = true; // declared while the plane was down
    const recovered = scheduler(); recovered.holdBoot(); await recovered.reconcileOnBoot();
    expect(built.tasks.get(id)).toMatchObject({ state: "WAITING_INPUT", pause_kind: "intervention_required" });
    // Re-parked at boot, no wake; the same boot's wake routes it again and the Harness-only refusal holds it.
    expect(attemptsOf(id).at(-1)!.reason).toMatch(/account_requires_harness/);
    expect(recovered.dispatches(id)[0]).toMatchObject({ phase: "reparked", reason: "start_not_entered" });
    expect(waits(id)[0]).toMatchObject({ auto_wakes: 0 });
    expect(start).not.toHaveBeenCalled();
    expect(live("account:acct")).toEqual([]);
  });

  it("Harness: a regrouped account re-routes at boot with no wake spent, and the start runs once", async () => {
    const id = await crashedAfterGrant({ harness: true, enforce: true });
    const start = vi.spyOn(built.registry.adapter(A), "start");
    config.accounts!.groups.acct!.members = [{ assistant: B, runAs: "plane" }];
    const recovered = scheduler(); recovered.holdBoot(); await recovered.reconcileOnBoot();
    expect(attemptsOf(id)[0]).toMatchObject({ state: "dropped" });
    expect(attemptsOf(id)[0]!.reason).toMatch(/account_changed/);
    expect(waits(id).filter((w) => /account_changed|start_not_entered/.test(w.reason ?? ""))).not.toEqual([]);
    expect(Math.max(...waits(id).map((w) => w.auto_wakes))).toBe(0);
    await until(() => built.tasks.get(id)?.state === "COMPLETED", "the re-routed start to run");
    expect(start).toHaveBeenCalledTimes(1);
    expect(live("account:acct")).toEqual([]);
  });

  it("legacy at runtime: a commit refused for a changed account re-parks the dispatch and spends one wake instead of staying ROUTING", async () => {
    await boot({ harness: false, enforce: false });
    const start = vi.spyOn(built.registry.adapter(A), "start");
    const s = scheduler(async (phase) => { if (phase === "materialized") config.accounts!.enforce = true; });
    const id = waiting(s);
    await s.tick(); await drain();
    await until(() => built.tasks.get(id)?.state === "WAITING_RESOURCE", "the re-park");
    expect(start).not.toHaveBeenCalled();
    expect(attemptsOf(id)[0]).toMatchObject({ state: "dropped", exit_proof: "never_entered" });
    expect(s.dispatches(id)[0]).toMatchObject({ phase: "reparked", reason: "start_not_entered" });
    expect(waits(id).at(-1)).toMatchObject({ kind: "time", reason: "start_not_entered", auto_wakes: 1 });
    // The next wake routes with enforcement on: a legacy start that needs an account is refused for the operator.
    instant += 1000; await s.tick(); await drain();
    await until(() => built.tasks.get(id)?.state === "WAITING_INPUT", "the Harness-only refusal");
  });

  it("a refused start that an earlier boot left at start_attempted (attempt dropped never_entered) re-parks with no wake", async () => {
    await boot({ harness: false, enforce: false });
    const s = scheduler(async (phase) => { if (phase === "start_attempted") throw new Error("crash"); });
    const id = waiting(s);
    await s.tick(); await drain();
    await until(() => s.dispatches(id)[0]?.phase === "start_attempted", "the crash after the mark");
    errors = errors.filter((e) => !/crash/.test(e instanceof Error ? e.message : String(e)));
    // What the commit's refusal left behind before this fix.
    db.prepare("UPDATE execution_attempts SET state = 'dropped', exit_proof = 'never_entered', final_at = ? WHERE task_id = ?").run(new Date(instant).toISOString(), id);
    await built.orchestrator.reconcileOnBoot();
    const recovered = scheduler(); recovered.holdBoot(); await recovered.reconcileOnBoot();
    expect(reparks(id)).toEqual([expect.objectContaining({ reason: "start_not_entered", autoWakes: 0 })]);
    await until(() => built.tasks.get(id)?.state === "COMPLETED", "the next wake to start it once");
  });

  it("leaves a start alone whose task is no longer ROUTING", async () => {
    await boot({ harness: false, enforce: false });
    const s = scheduler(async (phase) => { if (phase === "start_attempted") throw new Error("crash"); });
    const id = waiting(s);
    await s.tick(); await drain();
    await until(() => s.dispatches(id)[0]?.phase === "start_attempted", "the crash after the mark");
    errors = errors.filter((e) => !/crash/.test(e instanceof Error ? e.message : String(e)));
    db.prepare("UPDATE tasks SET state = 'WAITING_INPUT' WHERE id = ?").run(id);
    const recovered = scheduler(); recovered.holdBoot(); await recovered.reconcileOnBoot();
    expect(recovered.dispatches(id)[0]).toMatchObject({ phase: "start_attempted" });
    expect(reparks(id)).toEqual([]);
    expect(attemptsOf(id)[0]).toMatchObject({ state: "held" });
  });
});

describe("boot account reconcile, remaining guards (PR #310 review, mutations Md and F3)", () => {
  it("expires only the wait that names the attempt: a queued attempt next to a different active wait leaves it alone", async () => {
    // The first holds the account after R; the second routes, finds it full and waits queued.
    await boot();
    const gate = async (phase: string, d: { task_id: string }) => { if (phase === "routed" && d.task_id === firstId) await new Promise<void>((r) => { openGate = r; }); };
    const s = scheduler(gate);
    const first = waiting(s); firstId = first;
    await s.tick(); await drain();
    await until(() => live("account:acct").some((c) => c.task_id === first), "the first claim");
    const second = waiting(s);
    await s.tick(); await drain();
    await until(() => attemptsOf(second)[0]?.routing_decision_id != null && built.tasks.get(second)?.state === "WAITING_RESOURCE", "the second to wait queued");
    const generation = s.condition(second)!.generation;
    db.prepare("UPDATE wait_conditions SET attempt_id = NULL WHERE task_id = ? AND generation = ?").run(second, generation);
    config.accounts!.groups.acct!.members = [{ assistant: B, runAs: "plane" }];
    const recovered = scheduler(); recovered.holdBoot(); await recovered.reconcileOnBoot();
    expect(attemptsOf(second)[0]).toMatchObject({ state: "dropped" }); // its own account did change
    // but the wait is not its to expire: no boot re-park was written for it, and the wait was not marked expired by the boot
    expect(waits(second).map((w) => w.generation)).not.toContain(generation + 1);
    expect(db.prepare("SELECT state FROM wait_conditions WHERE task_id = ? AND generation = ?").get(second, generation)).not.toEqual({ state: "expired" });
    expect(waits(second).filter((w) => w.reason === "boot: account_changed")).toEqual([]);
  });

  it("a Harness start that meets a closed barrier parks (one wake) instead of failing the task", async () => {
    await boot({ enforce: false });
    built.holdBoot();
    const auth = { authorization: `Bearer ${readCredential(credentialPath(config.dir)).secrets[0]!.secret}` };
    const created = (await built.app.inject({ method: "POST", url: "/api/tasks", headers: auth, payload: { goal: WORK } })).json() as { taskId?: string; id?: string };
    const id = (created.taskId ?? created.id)!;
    await built.app.inject({ method: "POST", url: `/api/tasks/${id}/start`, headers: auth, payload: {} });
    await until(() => attemptsOf(id)[0]?.state === "dropped", "the commit to refuse");
    expect(attemptsOf(id)[0]!.reason).toMatch(/boot_barrier/);
    await until(() => built.tasks.get(id)?.state === "WAITING_RESOURCE", "the park");
    expect(waits(id).at(-1)).toMatchObject({ kind: "time", reason: "entry_refused: boot_barrier", auto_wakes: 1 });
  });
});
