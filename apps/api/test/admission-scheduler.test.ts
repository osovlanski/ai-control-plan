/**
 * Agentic OS Phase 1, slice C2a: the workspace admission hold across the scheduler.
 *
 * A second connection to the same database (`peer`) is the custodian: it closes, or closes and
 * reopens, the workspace at an exact point of an asynchronous scheduler path. `hold` leaves the
 * workspace closed; `cycle` closes and reopens it, so the phase reads open again and only the
 * generation tells an old request from a new one.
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
import { configureExitProofs, stopExitWatches } from "../src/modules/attempts.js";
import { FakeExitEvidence, setExitEvidence } from "../src/modules/exit-evidence.js";
import type { QuotaProbeService } from "../src/modules/quota-probe.js";
import { Scheduler, type SchedulerDeps } from "../src/modules/scheduler.js";
import { TaskAdmission, type TaskTicket } from "../src/modules/task-admission.js";
import { buildGuardedServer, type BuiltServer } from "../src/server.js";

const A = "fake-a" as AssistantId;
const T0 = Date.parse("2030-01-01T00:00:00Z");
let instant = T0;
const now = () => new Date(instant);
let home = ""; let db: Db; let peer: Db; let config: ResolvedConfig; let built: BuiltServer; let admission: TaskAdmission;
let errors: unknown[] = [];
let operations = 0;
/** Runs once, after the request was authenticated and before its handler. */
let between: (() => void) | undefined;

function move(action: "close" | "settle" | "reopen") {
  recordAdmission(peer, { workspace: config.workspace, operation: `op-${++operations}`, actor: "operator", reason: "maintenance", action, expected: readAdmission(peer, config.workspace) });
}
const hold = () => { move("close"); move("settle"); };
const cycle = () => { hold(); move("reopen"); };
const races = [["held", hold], ["closed and reopened", cycle]] as const;

async function boot(opts: { accounts?: boolean; harness?: boolean; resources?: Record<string, number> } = {}) {
  home = mkdtempSync(join(tmpdir(), "admission-scheduler-"));
  config = loadConfig({ AGENT_PLANE_HOME: home });
  config.assistants = { [A]: { provider: "fake" } };
  config.execution.harnessModes.single = opts.harness ?? true;
  config.scheduler = { ...config.scheduler, enabled: true, resources: opts.resources ?? {} };
  if (opts.accounts) {
    config.accounts = { enforce: true, defaultLimit: null, maxInheritedKeys: 3,
      groups: { acct: { provider: "fake", limit: 1, members: [{ assistant: A, runAs: "plane" }] } } };
  }
  db = openDb(config.dbPath);
  peer = openDb(config.dbPath);
  recordAdmission(peer, { workspace: config.workspace, operation: `op-${++operations}`, actor: "operator", reason: "fixture", action: "initialize", prior: "open", expected: null });
  move("reopen");
  admission = new TaskAdmission(db, config.workspace);
  built = buildGuardedServer({ config, db, now, registerExtraRoutes(app) {
    app.addHook("preHandler", async () => { const run = between; between = undefined; run?.(); });
  } });
  built.registry.init();
  await built.registry.syncAll();
  if (opts.accounts) Object.defineProperty(built.registry.adapter(A), "scopedSpawn", { value: true });
  setExitEvidence(db, new FakeExitEvidence());
  configureExitProofs(db, { watchMs: 5 });
}
/** The test's scheduler, with the server's own one stopped so only this one hears events. */
function scheduler(deps: Partial<SchedulerDeps> = {}) {
  built.scheduler.stop();
  return new Scheduler({ db, config, tasks: built.tasks, orchestrator: built.orchestrator, bus: built.bus, now, admission, onError: (e) => { errors.push(e); }, ...deps });
}
const create = (goal: string, ticket: TaskTicket) => db.transaction(() => built.tasks.create({ goal }, ticket).taskId).immediate();
function waiting(s: Scheduler, goal = "do the work") {
  const ticket = admission.capture();
  const id = create(goal, ticket);
  s.attach(id, { kind: "time", notBefore: now().toISOString() }, ticket);
  return id;
}
const auth = () => ({ authorization: `Bearer ${readCredential(credentialPath(config.dir)).secrets[0]!.secret}` });
const count = (table: string) => (peer.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
const live = () => peer.prepare("SELECT task_id FROM resource_claims WHERE released_at IS NULL").all();
const starts = () => vi.spyOn(built.registry.adapter(A), "start");
async function drain() { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); }
async function until(what: () => boolean, label: string) {
  for (let i = 0; i < 1000; i++) { if (what()) return; await new Promise((r) => setTimeout(r, 2)); }
  throw new Error(`timed out waiting for ${label}`);
}

afterEach(async () => {
  vi.useRealTimers();
  const unexpected = errors; errors = [];
  between = undefined;
  if (built) { await built.orchestrator.shutdown(); await built.app.close(); }
  if (db?.open) { stopExitWatches(db); db.close(); }
  if (peer?.open) peer.close();
  if (home) rmSync(home, { recursive: true, force: true });
  vi.restoreAllMocks();
  instant = T0;
  expect(unexpected.map((e) => (e instanceof Error ? e.message : String(e)))).toEqual([]);
});

describe("a wake", () => {
  it("reserves only under the generation it was asked in, and never without one", async () => {
    await boot(); const s = scheduler(); const provider = starts();
    const id = waiting(s); const old = admission.capture();
    const wait = s.condition(id);
    hold();
    for (const ticket of [undefined, null, old]) expect(await s.wake(id, 1, "timer", ticket)).toMatchObject({ outcome: "stale", reason: "task admission blocked" });
    move("reopen");
    for (const ticket of [undefined, null, old]) expect(await s.runNow(id, 1, false, ticket)).toMatchObject({ outcome: "stale", reason: "task admission blocked" });
    expect(s.condition(id)).toEqual(wait);
    expect(count("dispatches")).toBe(0);
    expect(count("execution_attempts")).toBe(0);
    expect(provider).not.toHaveBeenCalled();
    // The wait is demand, not permission: a request made now may grant it.
    expect(await s.runNow(id, 1, false, admission.capture())).toMatchObject({ outcome: "dispatched" });
    await until(() => built.tasks.get(id)?.state === "COMPLETED", "the task to run");
    expect(provider).toHaveBeenCalledTimes(1);
  });

  it.each(races)("reserves nothing when the workspace is %s during the quota probe", async (_name, change) => {
    await boot();
    const probes = { enabled: true, status: () => [], refresh: async () => { change(); return []; } } as unknown as QuotaProbeService;
    const s = scheduler({ probes });
    const ticket = admission.capture();
    const id = create("quota", ticket);
    s.attach(id, { kind: "quota", notBefore: now().toISOString() }, ticket);
    expect(await s.runNow(id, 1, false, ticket)).toMatchObject({ outcome: "stale", reason: "task admission blocked" });
    expect(s.condition(id)).toMatchObject({ generation: 1, state: "active" });
    expect(count("dispatches")).toBe(0);
  });

  it("does not probe a provider for quota under a hold", async () => {
    await boot(); const refresh = vi.fn(async () => []);
    const s = scheduler({ probes: { enabled: true, status: () => [], refresh } as unknown as QuotaProbeService });
    const ticket = admission.capture();
    const id = create("quota", ticket);
    s.attach(id, { kind: "quota", notBefore: now().toISOString() }, ticket);
    hold();
    await s.tick(); s.quotaObserved(); await drain();
    expect(refresh).not.toHaveBeenCalled();
  });
});

describe.each([true, false])("a reserved dispatch (Harness=%s)", (harness) => {
  describe.each(["reserved", "routed", "materialized"] as const)("at `%s`", (phase) => {
    it.each(races)("never reaches start when the workspace is %s, not even under a later tick", async (_name, change) => {
      await boot({ harness }); const provider = starts();
      let armed = true;
      const s = scheduler({ boundary: async (at) => { if (armed && at === phase) { armed = false; change(); } } });
      const id = waiting(s);
      await s.runNow(id, 1, false, admission.capture());
      const [stopped] = s.dispatches(id);
      expect(s.dispatches(id)).toHaveLength(1);
      expect(stopped).toMatchObject({ phase: "reserved" });
      expect(stopped!.routing_decision_id === null).toBe(phase === "reserved");
      expect(built.tasks.get(id)?.state).toBe("ROUTING");
      if (readAdmission(peer, config.workspace).phase !== "open") move("reopen");
      // The reservation keeps the authority it was made under. A new tick does not renew it.
      await s.tick(); await drain();
      const restarted = scheduler();
      await restarted.tick(); await drain();
      expect(restarted.dispatches(id)).toEqual([stopped]);
      expect(built.tasks.get(id)?.state).toBe("ROUTING");
      expect(provider).not.toHaveBeenCalled();
      expect(count("runs")).toBe(0);
      // Stopping is always allowed: the operator can end the stuck task.
      await restarted.cancel(id);
      expect(built.tasks.get(id)?.state).toBe("CANCELLED");
      expect(restarted.dispatches(id)[0]?.phase).toBe("cancelled");
      expect(live()).toEqual([]);
    });
  });

  it("whose authority was never recorded does not start", async () => {
    await boot({ harness }); const provider = starts();
    const s = scheduler({ boundary: async (at) => { if (at === "reserved") peer.exec("DELETE FROM admission_permits"); } });
    const id = waiting(s);
    await s.runNow(id, 1, false, admission.capture());
    await s.tick(); await drain();
    expect(s.dispatches(id)).toEqual([expect.objectContaining({ phase: "reserved" })]);
    expect(provider).not.toHaveBeenCalled();
  });
});

describe("the grant pass", () => {
  /** One task holds the only account unit at `routed`; the second has its route and waits for the unit. */
  async function contended() {
    await boot({ accounts: true });
    let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
    let first = "";
    const s = scheduler({ boundary: async (phase, d) => { if (phase === "routed" && d.task_id === first) await gate; } });
    first = waiting(s); instant += 1;
    const second = waiting(s);
    void s.tick();
    await until(() => live().length === 1 && s.dispatches(second)[0]?.phase === "reparked", "the second task to queue");
    await drain();
    return { s, first, second, release };
  }

  it("grants nothing without the current generation, and leaves the queue as it was", async () => {
    const { s, first, second, release } = await contended();
    const old = admission.capture();
    hold();
    await s.cancel(first); release(); // ending work is allowed, and gives its unit back
    await until(() => live().length === 0, "the unit to come back during the hold");
    const wait = s.condition(second);
    for (const ticket of [undefined, null, old]) expect(await s.grantPass(ticket)).toEqual([]);
    move("reopen");
    expect(await s.grantPass(old)).toEqual([]);
    expect(s.condition(second)).toEqual(wait);
    expect(s.dispatches(second)).toHaveLength(1);
    expect(live()).toEqual([]);
    const granted = await s.grantPass(admission.capture());
    expect(granted).toHaveLength(1);
    await until(() => built.tasks.get(second)?.state === "COMPLETED", "the granted task to run");
  });

  it("asked for by a release before a close and reopen does not run under the new generation", async () => {
    const { s, second } = await contended();
    s.groupChanged(); // the event asks for a pass on the next microtask
    cycle();
    const pass = vi.spyOn(s, "grantPass");
    await drain();
    expect(pass).toHaveBeenCalledTimes(1);
    expect(await pass.mock.results[0]!.value).toEqual([]);
    expect(s.dispatches(second)).toHaveLength(1);
  });
});

describe("events that wake work on a microtask", () => {
  it("a finished dependency before a close and reopen wakes nothing afterwards; the next tick does", async () => {
    await boot(); const s = scheduler(); const ticket = admission.capture();
    const parent = create("parent", ticket);
    const child = create("child", ticket);
    s.attach(child, { kind: "dependency", dependsOn: [parent], onDependencyFailure: "wake-anyway" }, ticket);
    built.tasks.transition(parent, "CANCELLED");
    cycle();
    await drain();
    expect(s.condition(child)).toMatchObject({ generation: 1, state: "active" });
    expect(count("dispatches")).toBe(0);
    await s.tick();
    await until(() => built.tasks.get(child)?.state === "COMPLETED", "the child to run under the new generation");
  });
});

describe("schedules", () => {
  const hourly = { goal: "hourly", cron: "0 * * * *", timezone: "UTC" };
  const occurrences = () => peer.prepare("SELECT occurrence_at, outcome FROM schedule_occurrences ORDER BY occurrence_at").all();

  it.each([["held", hold], ["never initialized", () => { peer.exec("DELETE FROM workspace_admission; DELETE FROM admission_audit"); }]] as const)("fire nothing and move nothing while the workspace is %s", async (_name, change) => {
    await boot(); const s = scheduler(); const { scheduleId } = s.schedules.create(hourly);
    const before = s.schedules.get(scheduleId);
    change();
    instant = Date.parse("2030-01-01T03:10:00Z");
    await s.tick(); await drain();
    expect(s.schedules.get(scheduleId)).toEqual(before);
    expect(occurrences()).toEqual([]);
    expect(count("tasks")).toBe(0);
  });

  it("catch up once after a reopen, by the ordinary catch-up rule", async () => {
    await boot(); const s = scheduler(); s.schedules.create(hourly);
    hold(); instant = Date.parse("2030-01-01T03:10:00Z"); await s.tick();
    move("reopen");
    await s.tick(); await s.tick();
    expect(count("tasks")).toBe(1);
    expect(occurrences()).toEqual([
      { occurrence_at: "2030-01-01T01:00:00.000Z", outcome: "skipped-catch-up" },
      { occurrence_at: "2030-01-01T02:00:00.000Z", outcome: "skipped-catch-up" },
      { occurrence_at: "2030-01-01T03:00:00.000Z", outcome: "created" },
    ]);
  });

  it("due in a tick that started before a close and reopen commit no occurrence, task or next fire", async () => {
    await boot(); const s = scheduler(); const { scheduleId } = s.schedules.create(hourly);
    instant = Date.parse("2030-01-01T01:00:00Z");
    const before = s.schedules.get(scheduleId); const old = admission.capture();
    cycle();
    for (const ticket of [undefined, null, old]) s.schedules.fireDue("catch-up", ticket);
    expect(errors.splice(0).map((e) => (e as Error).message)).toEqual(Array(3).fill("task admission blocked"));
    expect(s.schedules.get(scheduleId)).toEqual(before);
    expect(occurrences()).toEqual([]);
    expect(count("tasks")).toBe(0);
  });

  it("promote a queued occurrence only under the generation of the event that asked", async () => {
    await boot(); const s = scheduler();
    const { scheduleId } = s.schedules.create({ ...hourly, overlap: "queue" });
    instant = Date.parse("2030-01-01T01:00:00Z"); s.schedules.fireDue("catch-up", admission.capture());
    const first = s.schedules.occurrences(scheduleId)[0]!.taskId!;
    instant = Date.parse("2030-01-01T02:00:00Z"); s.schedules.fireDue("catch-up", admission.capture());
    expect(occurrences()).toHaveLength(2);
    built.tasks.transition(first, "CANCELLED"); // asks for the promotion on a microtask
    cycle();
    await drain();
    expect(errors.splice(0).map((e) => (e as Error).message)).toEqual(["task admission blocked"]);
    expect(count("tasks")).toBe(1);
    expect(occurrences()[1]).toMatchObject({ outcome: "queued" });
    s.schedules.drain(admission.capture());
    expect(count("tasks")).toBe(2);
    expect(occurrences()[1]).toMatchObject({ outcome: "created" });
  });
});

describe("the timer under a hold", () => {
  it("keeps the bounded sweep instead of spinning on overdue waits and schedules", async () => {
    await boot(); const s = scheduler();
    waiting(s); s.schedules.create({ goal: "hourly", cron: "0 * * * *", timezone: "UTC" });
    instant += 2 * 3_600_000;
    hold();
    const timers = vi.spyOn(globalThis, "setTimeout");
    s.startTimer();
    expect(timers.mock.calls.at(-1)![1]).toBe(60_000);
    s.stop(); timers.mockRestore();
    const next = scheduler(); move("reopen");
    const open = vi.spyOn(globalThis, "setTimeout");
    next.startTimer();
    expect(open.mock.calls.at(-1)![1]).toBe(1);
    next.stop();
  });
});

describe("operator requests", () => {
  const blocked = { reason: "admission_blocked", error: "task admission blocked", retryable: false };
  const send = (method: "POST" | "PATCH" | "DELETE", url: string, payload: Record<string, unknown> = {}) =>
    built.app.inject({ method, url, headers: auth(), ...(method === "DELETE" ? {} : { payload }) });
  const snapshot = () => ["tasks", "wait_conditions", "dispatches", "execution_attempts", "schedules", "runs", "scheduler_events", "idempotency_records"].map((t) => peer.prepare(`SELECT * FROM ${t}`).all());

  it.each(races)("change nothing when the workspace is %s after they arrived", async (_name, change) => {
    await boot();
    const ticket = admission.capture();
    const created = create("created", ticket);
    const parked = create("parked", ticket);
    built.scheduler.attach(parked, { kind: "time", notBefore: new Date(T0 + 3_600_000).toISOString() }, ticket);
    const { scheduleId } = built.scheduler.schedules.create({ goal: "hourly", cron: "0 * * * *", timezone: "UTC" });
    const before = snapshot(); const provider = starts();
    const later = { kind: "time", notBefore: new Date(T0 + 7_200_000).toISOString() };
    const requests: Array<["POST" | "PATCH" | "DELETE", string, Record<string, unknown>?]> = [
      ["POST", `/api/tasks/${created}/start`, { idempotencyKey: "fixture-request-0001" }],
      ["POST", `/api/tasks/${created}/wait`, later],
      ["POST", `/api/tasks/${parked}/wait`, later],
      ["POST", `/api/tasks/${parked}/run-now`],
      ["POST", `/api/tasks/${parked}/restart`],
      ["POST", `/api/tasks/${created}/parallel`, { assistants: [A, A] }],
      ["POST", "/api/schedules", { goal: "x", cron: "0 * * * *", timezone: "UTC" }],
      ["PATCH", `/api/schedules/${scheduleId}`, { goal: "y" }],
      ["DELETE", `/api/schedules/${scheduleId}`],
    ];
    for (const [method, url, payload] of requests) {
      if (readAdmission(peer, config.workspace).phase !== "open") move("reopen");
      between = change; // authenticated, then the workspace changes before the handler
      const res = await send(method, url, payload);
      expect({ url, status: res.statusCode, body: res.json() }).toEqual({ url, status: 409, body: blocked });
    }
    expect(snapshot()).toEqual(before);
    expect(provider).not.toHaveBeenCalled();
    // Authentication still comes first.
    expect((await built.app.inject({ method: "POST", url: `/api/tasks/${parked}/run-now`, headers: { authorization: "Bearer FAKE-token-not-real" }, payload: {} })).statusCode).toBe(401);
  });

  it("still allow a cancel under a hold, and work again after the reopen", async () => {
    await boot(); const ticket = admission.capture();
    const parked = create("parked", ticket);
    built.scheduler.attach(parked, { kind: "time", notBefore: new Date(T0 + 3_600_000).toISOString() }, ticket);
    const direct = create("direct", ticket);
    hold();
    expect((await send("POST", `/api/tasks/${parked}/cancel`)).statusCode).toBe(200);
    expect(built.tasks.get(parked)?.state).toBe("CANCELLED");
    move("reopen");
    expect((await send("POST", `/api/tasks/${direct}/start`)).statusCode).toBe(200);
    await until(() => built.tasks.get(direct)?.state === "COMPLETED", "the direct start to run");
  });
});
