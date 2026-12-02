/**
 * qcq-05a (review packet section 3, tests 9 and the window part of 10): `POST /api/tasks/:id/start` with
 * `deferToWindow: true` acts on a `run-in-window` recommendation. The task waits for its window on a time
 * wait carrying the bound; nothing starts early, nothing starts late, a restart keeps the bound, and the
 * provider-entry commit is the authoritative recheck. The recommendation is stubbed on `runEstimates.forTask`
 * (the estimator itself is qcq-01's and has its own tests); the clock is faked for `Date` only, so real
 * timers still drive the runs.
 */
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AssistantId, WindowBound } from "@agent-plane/core";
import { atomicWriteCredential, credentialPath, readCredential } from "../src/auth/credential-file.js";
import { loadConfig, type ResolvedConfig } from "../src/config.js";
import { openDb, type Db } from "../src/db/index.js";
import { configureExitProofs, configureWindowRechecks, stopExitWatches, windowRecheckDepsOf } from "../src/modules/attempts.js";
import { FakeExitEvidence, setExitEvidence } from "../src/modules/exit-evidence.js";
import type { TaskEstimate } from "../src/modules/run-estimate.js";
import { buildServer, type BuiltServer } from "../src/server.js";

const A = "fake-a" as AssistantId; const B = "fake-b" as AssistantId;
// Thursday 2026-12-03 10:00 Asia/Jerusalem; the window is Sunday 2026-12-06 19:00 to 23:00 Asia/Jerusalem (UTC+2).
const THU_1000 = Date.parse("2026-12-03T08:00:00.000Z");
const SUN_1900 = "2026-12-06T17:00:00.000Z";
const SUN_2300 = "2026-12-06T21:00:00.000Z";
const MON_1900 = "2026-12-07T17:00:00.000Z";
const MON_2300 = "2026-12-07T21:00:00.000Z";
const at = (iso: string, plusMs = 0) => vi.setSystemTime(Date.parse(iso) + plusMs);

let home: string; let db: Db; let config: ResolvedConfig; let built: BuiltServer | undefined;
/** What the stubbed estimator recommends next. */
let rec: { action: string; start?: string; end?: string };

function configure(opts: { harness: boolean; act?: boolean; enforce?: boolean; sched?: boolean }) {
  config = loadConfig({ AGENT_PLANE_HOME: home });
  config.assistants = { [A]: { provider: "fake" }, [B]: { provider: "fake" } };
  config.scheduler = { ...config.scheduler, enabled: opts.sched ?? true, resources: {} };
  config.execution.harnessModes.single = opts.harness;
  config.policy.approvalMode = "prompt-on-escalation"; // `[FAKE:APPROVAL]` holds a live provider until answered
  config.windowing = { actOnRecommendation: opts.act ?? true, windowMinSliceMs: 10 * 60_000 };
  config.accounts = { enforce: opts.enforce ?? false, defaultLimit: null, maxInheritedKeys: 3,
    groups: opts.enforce ? { acct: { provider: "fake", limit: 1, members: [{ assistant: A, runAs: "plane" }, { assistant: B, runAs: "plane" }] } } : {} };
}

/** A plane on `db`, booted the way the entry boots it. */
async function up(): Promise<BuiltServer> {
  const b = buildServer({ config, db });
  b.holdBoot();
  vi.spyOn(b.runEstimates, "forTask").mockImplementation((taskId: string, options?: { assistantId?: string }) => ({
    taskId, advisory: true, routing: { chosen: options?.assistantId ?? A, ruleFired: "test", whatIf: true },
    estimate: { estimatorVersion: "FAKE-estimator-1", evidence: { cohort: "assistant", sampleSize: 3, runIds: ["run_FAKE_1", "run_FAKE_2"], missing: [] } },
    recommendation: { advisory: true, action: rec.action, startAt: rec.start ?? null,
      window: rec.start ? { kind: "evening", start: rec.start, end: rec.end!, localStart: "Sun 19:00", localEnd: "Sun 23:00" } : null,
      expectedCompletion: null, speedWeight: 0.5, deadline: null, meetsDeadline: null, reasons: [`FAKE ${rec.action}`], unchanged: [] },
    policy: { timezone: "Asia/Jerusalem", eveningsAllowed: true, weekendsAllowed: false },
  }) as unknown as TaskEstimate);
  b.registry.init(); await b.registry.syncAll();
  for (const id of [A, B]) Object.defineProperty(b.registry.adapter(id), "scopedSpawn", { value: true });
  await b.orchestrator.reconcileOnBoot();
  await b.scheduler.reconcileOnBoot();
  b.releaseBoot();
  return b;
}
async function boot(opts: Parameters<typeof configure>[0]) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(THU_1000);
  home = mkdtempSync(join(tmpdir(), "qcq-05-window-"));
  configure(opts);
  db = openDb(config.dbPath);
  setExitEvidence(db, new FakeExitEvidence());
  configureExitProofs(db, { watchMs: 5 });
  rec = { action: "run-in-window", start: SUN_1900, end: SUN_2300 };
  built = await up();
}
/** Stops this plane (the database stays) and boots a new one on it. */
async function restart() {
  built!.scheduler.stop();
  await built!.orchestrator.shutdown(); await built!.app.close();
  built = await up();
}
afterEach(async () => {
  if (built) { built.scheduler.stop(); await built.orchestrator.shutdown(); await built.app.close(); built = undefined; }
  if (db?.open) { stopExitWatches(db); db.close(); }
  if (home) rmSync(home, { recursive: true, force: true });
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const auth = () => ({ authorization: `Bearer ${readCredential(credentialPath(config.dir)).secrets[0]!.secret}` });
const start = (taskId: string, payload: Record<string, unknown> = {}, headers = auth()) => built!.app.inject({ method: "POST", url: `/api/tasks/${taskId}/start`, headers, payload });
const task = (goal: string) => built!.tasks.create({ goal }).taskId;
const runs = (taskId: string) => db.prepare("SELECT id, assistant_id FROM runs WHERE task_id = ?").all(taskId) as { id: string; assistant_id: string }[];
const windowOf = (taskId: string): WindowBound | undefined => built!.scheduler.condition(taskId)?.window;
const pendingApproval = (taskId: string) => db.prepare("SELECT a.provider_request_id AS id FROM approvals a JOIN runs r ON r.id = a.session_id WHERE r.task_id = ? AND a.state = 'pending'").get(taskId) as { id: string } | undefined;
async function until(what: () => boolean, label: string, ms = 4000) {
  const t0 = performance.now();
  while (!what()) {
    if (performance.now() - t0 > ms) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 5));
    vi.setSystemTime(Date.now() + 5); // the faked clock moves with the polls, so leases and exit watches see time pass
  }
}
function credentialWith(capabilities: string[]) {
  const path = credentialPath(config.dir);
  const file = readCredential(path);
  const next = { kid: `k_${randomBytes(4).toString("hex")}`, secret: randomBytes(32).toString("base64url"), capabilities, createdAt: new Date().toISOString(), notAfter: null };
  file.secrets.push(next);
  atomicWriteCredential(path, file);
  return { authorization: `Bearer ${next.secret}` };
}
const wakeAll = async (taskId: string) => {
  const g = built!.scheduler.condition(taskId)!.generation;
  await Promise.all([built!.scheduler.tick(), built!.scheduler.wake(taskId, g, "timer"), built!.scheduler.wake(taskId, g, "event"), built!.scheduler.wake(taskId, g, "event")]);
};

describe("qcq-05 test 9: no bound unless acted on", () => {
  it("with the opt-in off, deferToWindow is refused and nothing is written", async () => {
    await boot({ harness: true, act: false });
    const id = task("do the work");
    const res = await start(id, { assistantId: A, deferToWindow: true });
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toMatchObject({ reason: "act_on_recommendation_off" });
    expect(built!.tasks.get(id)?.state).toBe("CREATED");
    expect(built!.scheduler.condition(id)).toBeUndefined();
  });

  it("run-now starts as without the flag; quota-reset and approval waits are not deferrable", async () => {
    await boot({ harness: true });
    rec = { action: "run-now" };
    const now = task("do the work");
    const res = await start(now, { assistantId: A, deferToWindow: true });
    expect(res.statusCode, res.body).toBe(200);
    await until(() => built!.tasks.get(now)?.state === "COMPLETED", "the run-now start");
    expect(built!.scheduler.condition(now)).toBeUndefined();

    for (const action of ["wait-for-quota-reset", "wait-for-approval"]) {
      rec = { action };
      const id = task("do the work");
      const r = await start(id, { assistantId: A, deferToWindow: true });
      expect(r.statusCode, r.body).toBe(409);
      expect(r.json()).toMatchObject({ reason: "not_deferrable", recommendation: action });
      expect(built!.tasks.get(id)?.state).toBe("CREATED");
      expect(built!.scheduler.condition(id)).toBeUndefined();
      expect(runs(id)).toEqual([]);
    }
  });

  it("needs tasks.start: an estimate-only credential cannot schedule execution", async () => {
    await boot({ harness: true });
    const id = task("do the work");
    const res = await start(id, { assistantId: A, deferToWindow: true }, credentialWith(["routing.read", "tasks.read"]));
    expect(res.statusCode).toBe(403);
    expect(built!.scheduler.condition(id)).toBeUndefined();
  });

  it("a disabled scheduler refuses the deferral: nothing would ever start it", async () => {
    await boot({ harness: true, sched: false });
    const id = task("do the work");
    const res = await start(id, { assistantId: A, deferToWindow: true });
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toMatchObject({ reason: "scheduler_disabled" });
    expect(built!.tasks.get(id)?.state).toBe("CREATED");
  });
});

describe("qcq-05 test 9: window durability", () => {
  for (const harness of [true, false]) {
    it(`defers to Sunday 19:00 Asia/Jerusalem, survives a restart and duplicate wakes, and starts exactly once inside the window (${harness ? "Harness" : "legacy"})`, async () => {
      await boot({ harness });
      const spy = vi.spyOn(built!.registry.adapter(A), "start");
      const id = task("do the work");
      const res = await start(id, { assistantId: A, deferToWindow: true, idempotencyKey: "qcq05-defer-0001-FAKE" });
      expect(res.statusCode, res.body).toBe(202);
      expect(res.json()).toMatchObject({ deferred: true, reason: "deferred_to_window", state: "WAITING_RESOURCE", assistantId: A,
        window: { action: "run-in-window", start: SUN_1900, end: SUN_2300, minSliceMs: 600_000, assistantId: A, compositionDigest: null,
          estimatorVersion: "FAKE-estimator-1", evidenceRunIds: ["run_FAKE_1", "run_FAKE_2"], approvalMode: "prompt-on-escalation", readOnly: false, replans: 0 } });
      expect(res.json().window.policyHash).toMatch(/^sha256:[0-9a-f]{64}$/);
      // A replay of the same key answers the deferral, and defers nothing twice.
      const replay = await start(id, { assistantId: A, deferToWindow: true, idempotencyKey: "qcq05-defer-0001-FAKE" });
      expect(replay.statusCode).toBe(202);
      expect(replay.json()).toMatchObject({ deferred: true, replayed: true });
      expect(built!.scheduler.condition(id)).toMatchObject({ state: "active", kind: "time", notBefore: SUN_1900, generation: 1, window: { start: SUN_1900 } });

      // Early: timer, event and tick wakes are inert, before and after a restart.
      at(SUN_1900, -60_000);
      await wakeAll(id);
      await restart();
      const spy2 = vi.spyOn(built!.registry.adapter(A), "start");
      await wakeAll(id);
      expect(runs(id)).toEqual([]);
      expect(spy).not.toHaveBeenCalled();
      expect(spy2).not.toHaveBeenCalled();
      expect(built!.tasks.get(id)?.state).toBe("WAITING_RESOURCE");

      // Inside the window: one start, however many wakes arrive.
      at(SUN_1900, 5 * 60_000);
      await wakeAll(id);
      await until(() => built!.tasks.get(id)?.state === "COMPLETED", "the deferred start");
      await wakeAll(id).catch(() => undefined);
      expect(runs(id)).toHaveLength(1);
      expect(spy2).toHaveBeenCalledTimes(1);
      expect(built!.scheduler.dispatches(id)).toEqual([expect.objectContaining({ condition_generation: 1, phase: "started" })]);
    });
  }

  it("restarted after the window closed: nothing starts late, and the task re-plans to the next window", async () => {
    await boot({ harness: true });
    const id = task("do the work");
    expect((await start(id, { assistantId: A, deferToWindow: true })).statusCode).toBe(202);
    at(SUN_2300, -5 * 60_000); // less than the 10-minute slice left
    rec = { action: "run-in-window", start: MON_1900, end: MON_2300 };
    await restart(); // boot's own wake finds the window closed
    await wakeAll(id);
    expect(runs(id)).toEqual([]);
    expect(built!.scheduler.condition(id)).toMatchObject({ state: "active", kind: "time", generation: 2, notBefore: MON_1900, autoWakes: 1,
      window: { start: MON_1900, end: MON_2300, replans: 1 } });
    expect(built!.scheduler.events(id).map((e) => e.type)).toContain("window.replanned");
    at(MON_1900, 60_000);
    await wakeAll(id);
    await until(() => built!.tasks.get(id)?.state === "COMPLETED", "the re-planned start");
    expect(runs(id)).toHaveLength(1);
  });

  it("a closed window with no new window pauses for the operator, who can attach a wait again", async () => {
    await boot({ harness: true });
    const id = task("do the work");
    expect((await start(id, { assistantId: A, deferToWindow: true })).statusCode).toBe(202);
    at(SUN_2300, 60_000);
    rec = { action: "wait-for-approval" };
    await wakeAll(id);
    expect(built!.tasks.get(id)).toMatchObject({ state: "WAITING_INPUT", pause_kind: "window_replan" });
    expect(runs(id)).toEqual([]);
    const ev = built!.scheduler.events(id).find((e) => e.type === "window.replanned");
    expect(ev?.payload).toMatchObject({ outcome: "paused", recommendation: "wait-for-approval" });
    // The operator decides: a plain time wait (no bound) is accepted from this pause.
    expect(built!.scheduler.attach(id, { kind: "time", notBefore: new Date().toISOString() })).toMatchObject({ state: "active" });
    expect(windowOf(id)).toBeUndefined();
  });

  it("an operator run-now before the window starts the task and drops the bound", async () => {
    await boot({ harness: true });
    const id = task("do the work");
    expect((await start(id, { assistantId: A, deferToWindow: true })).statusCode).toBe(202);
    const r = await built!.scheduler.runNow(id);
    expect(r.outcome).toBe("dispatched");
    await until(() => built!.tasks.get(id)?.state === "COMPLETED", "the operator's start");
    expect(runs(id)).toHaveLength(1);
  });

  it("held for capacity until the window closes: the bound survives the resource_wait re-park, and the task re-plans instead of starting late", async () => {
    await boot({ harness: true, enforce: true });
    // A short window and no minimum slice, so the live holder's 60 s lease never lapses across the clock moves.
    config.windowing = { actOnRecommendation: true, windowMinSliceMs: 0 };
    const END = "2026-12-06T17:00:50.000Z";
    rec = { action: "run-in-window", start: SUN_1900, end: END };
    const id = task("do the work");
    expect((await start(id, { assistantId: A, deferToWindow: true })).statusCode).toBe(202);
    at(SUN_1900);
    const holder = task("hold the account [FAKE:APPROVAL]");
    expect((await start(holder, { assistantId: B })).statusCode).toBe(200);
    await until(() => pendingApproval(holder) !== undefined, "the holder to hold the account");
    at(SUN_1900, 5_000);
    await wakeAll(id);
    await until(() => built!.scheduler.condition(id)?.kind === "resource", "the resource_wait re-park");
    expect(built!.scheduler.condition(id)).toMatchObject({ state: "active", kind: "resource", resource: "account:acct", window: { start: SUN_1900, end: END } });

    // The window closes while the account is held; then the account frees. Neither the grant pass nor a wake starts it late.
    at(END, 1_000);
    rec = { action: "run-in-window", start: MON_1900, end: MON_2300 };
    await built!.orchestrator.respondApproval(holder, pendingApproval(holder)!.id, true);
    await until(() => built!.tasks.get(holder)?.state === "COMPLETED", "the holder to finish");
    await built!.scheduler.grantPass();
    await wakeAll(id);
    expect(runs(id)).toEqual([]);
    expect(built!.scheduler.condition(id)).toMatchObject({ state: "active", kind: "resource", notBefore: MON_1900, window: { start: MON_1900, replans: 1 } });
    expect(built!.scheduler.events(id).find((e) => e.type === "window.replanned")?.payload).toMatchObject({ outcome: "replanned" });
    at(MON_1900, 60_000);
    await wakeAll(id);
    await built!.scheduler.grantPass();
    await until(() => built!.tasks.get(id)?.state === "COMPLETED", "the start in the next window");
    expect(runs(id)).toEqual([{ id: expect.any(String), assistant_id: A }]);
  });
});

/**
 * Runs `mutate` inside the dispatch's preparation, after W, R and R's early rechecks passed and before the
 * provider-entry commit: in the scheduler's `beforeStart` (both paths call it before the commit).
 */
function afterPrecheck(mutate: () => void) {
  const startTask = built!.orchestrator.startTask.bind(built!.orchestrator);
  vi.spyOn(built!.orchestrator, "startTask").mockImplementationOnce(async (taskId, assistantId, options = {}) =>
    startTask(taskId, assistantId, { ...options, beforeStart: async () => { await options.beforeStart?.(); mutate(); } }));
}

describe("qcq-05 test 10: the commit is the authoritative window recheck", () => {
  for (const harness of [true, false]) {
    it(`the window closes between the wake and the commit: refused before provider entry, the task re-plans (${harness ? "Harness" : "legacy"})`, async () => {
      await boot({ harness });
      const id = task("do the work");
      expect((await start(id, { assistantId: A, deferToWindow: true })).statusCode).toBe(202);
      const spy = vi.spyOn(built!.registry.adapter(A), "start");
      // After W, R and the early checks (05b: R rechecks after recomposition), inside preparation: the clock
      // crosses the window's last slice.
      afterPrecheck(() => at(SUN_2300, -60_000));
      rec = { action: "wait-for-approval" };
      at(SUN_1900, 60_000);
      await wakeAll(id);
      // The refusal re-parks with the bound carried (Harness: the entry-refusal park; legacy: the never-entered re-route) ...
      await until(() => (built!.scheduler.condition(id)?.generation ?? 0) > 1 && built!.tasks.get(id)?.state === "WAITING_RESOURCE", "the refusal's re-park");
      expect(built!.scheduler.condition(id)).toMatchObject({ state: "active", window: { start: SUN_1900, end: SUN_2300 } });
      // ... and its wake re-plans instead of starting late.
      await wakeAll(id);
      expect(spy).not.toHaveBeenCalled();
      // The Harness session row exists (it is bound before its commit); no provider ran under it.
      if (!harness) expect(runs(id)).toEqual([]);
      const attempts = db.prepare("SELECT state, exit_proof, reason FROM execution_attempts WHERE task_id = ?").all(id) as { state: string; exit_proof: string; reason: string }[];
      expect(attempts).toEqual([expect.objectContaining({ state: "dropped", exit_proof: "never_entered", reason: expect.stringContaining("recommendation_window_closed") })]);
      expect(built!.tasks.get(id)).toMatchObject({ pause_kind: "window_replan" });
    });

    it(`positive control: nothing changes during preparation, and the still-open window enters the provider exactly once (${harness ? "Harness" : "legacy"})`, async () => {
      await boot({ harness });
      const id = task("do the work");
      expect((await start(id, { assistantId: A, deferToWindow: true })).statusCode).toBe(202);
      const spy = vi.spyOn(built!.registry.adapter(A), "start");
      afterPrecheck(() => at(SUN_1900, 30 * 60_000));
      at(SUN_1900, 60_000);
      await wakeAll(id);
      await until(() => built!.tasks.get(id)?.state === "COMPLETED", "the start");
      expect(spy).toHaveBeenCalledTimes(1);
      expect(runs(id)).toHaveLength(1);
    });
  }
});

describe("qcq-05 #329 review B1: the timer starts the assistant the operator confirmed", () => {
  const ranOn = (taskId: string) => runs(taskId).map((r) => r.assistant_id);
  for (const harness of [true, false]) {
    it(`a deferral naming the router's non-default assistant runs on it at the window (${harness ? "Harness" : "legacy"})`, async () => {
      await boot({ harness });
      const id = task("do the work"); // the router's default for this task is A
      const res = await start(id, { assistantId: B, deferToWindow: true });
      expect(res.statusCode, res.body).toBe(202);
      expect(res.json()).toMatchObject({ assistantId: B, window: { assistantId: B } });
      at(SUN_1900, 60_000);
      await wakeAll(id);
      await until(() => built!.tasks.get(id)?.state === "COMPLETED", "the deferred start");
      expect(ranOn(id)).toEqual([B]);
    });
  }

  it("the default assistant named explicitly still runs on it", async () => {
    await boot({ harness: true });
    const id = task("do the work");
    expect((await start(id, { assistantId: A, deferToWindow: true })).statusCode).toBe(202);
    at(SUN_1900, 60_000);
    await wakeAll(id);
    await until(() => built!.tasks.get(id)?.state === "COMPLETED", "the deferred start");
    expect(ranOn(id)).toEqual([A]);
  });
});

/**
 * qcq-05b (packet section 3, test 10): the other commit rechecks of a bounded start. Each mutation lands after
 * W, R and R's early rechecks (inside preparation, before the provider-entry commit), so only the commit can
 * refuse it; each refuses with its own reason, zero provider calls, the attempt `dropped` `never_entered`.
 * The same mutations made before the window (and across a restart) are refused early, at R, with the same reason.
 */
describe("qcq-05b test 10: every commit recheck of a bounded start", () => {
  /**
   * A pending approval on the task. `live`: a live legacy run whose newest event asks for one (the combined
   * reader's legacy half; only after the precheck, since a live run is also an owner the wake would not pass).
   * Otherwise a Harness approval row still `pending` on an ended session of the task.
   */
  const insertPendingApproval = (taskId: string, live: boolean) => {
    const runId = `run_FAKE_pending_${randomBytes(3).toString("hex")}`;
    const nowIso = new Date().toISOString();
    db.prepare("INSERT INTO runs (id, task_id, assistant_id, state, started_at, ended_at) VALUES (?, ?, ?, ?, ?, ?)").run(runId, taskId, A, live ? "ACTIVE" : "CANCELLED", nowIso, live ? null : nowIso);
    if (live) db.prepare("INSERT INTO events (run_id, seq, ts, type) VALUES (?, 1, ?, 'approval.requested')").run(runId, nowIso);
    else db.prepare("INSERT INTO approvals (id, session_id, provider_request_id, state, created_at, updated_at) VALUES (?, ?, 'FAKE-request', 'pending', ?, ?)").run(`apr_FAKE_${runId}`, runId, nowIso, nowIso);
  };
  /** Rewrites the recorded confirmation on the task's bounded wait (a changed confirmed assistant or digest). */
  const rewriteBound = (taskId: string, patch: Partial<WindowBound>) => {
    const row = db.prepare("SELECT generation, window_json FROM wait_conditions WHERE task_id = ? AND window_json IS NOT NULL ORDER BY generation DESC LIMIT 1").get(taskId) as { generation: number; window_json: string };
    db.prepare("UPDATE wait_conditions SET window_json = ? WHERE task_id = ? AND generation = ?").run(JSON.stringify({ ...JSON.parse(row.window_json), ...patch }), taskId, row.generation);
  };
  const spendExhausted = () => {
    const real = windowRecheckDepsOf(db)!;
    configureWindowRechecks(db, { ...real, spendExhausted: () => "FAKE task budget exhausted (max_tokens)" });
  };
  const holds: Array<[string, (taskId: string) => void]> = [
    ["pending_approval", (id) => insertPendingApproval(id, true)],
    ["approval_loosened", () => { config.policy.approvalMode = "auto-approve"; }],
    ["route_changed", (id) => rewriteBound(id, { assistantId: B })],
    ["route_changed", (id) => rewriteBound(id, { compositionDigest: `sha256:${"a".repeat(64)}` })],
    ["assistant_disabled", () => { db.prepare("UPDATE assistants SET operator_state = 'disabled' WHERE id = ?").run(A); }],
    ["composer_budget_exhausted", () => spendExhausted()],
    ["workspace_read_only", () => { config.policy.approvalMode = "read-only"; }],
  ];
  const attemptsOf = (id: string) => db.prepare("SELECT state, exit_proof, reason FROM execution_attempts WHERE task_id = ?").all(id) as { state: string; exit_proof: string; reason: string }[];
  const refusals = (id: string) => built!.scheduler.events(id).filter((e) => e.type === "window.refused").map((e) => e.payload as Record<string, unknown>);

  for (const harness of [true, false]) {
    const path = harness ? "Harness" : "legacy";
    for (const [reason, mutate] of holds) {
      it(`${reason} after the precheck: the commit refuses, nothing runs, the task holds for an operator (${path})`, async () => {
        await boot({ harness });
        const id = task("do the work");
        expect((await start(id, { assistantId: A, deferToWindow: true })).statusCode).toBe(202);
        const spy = vi.spyOn(built!.registry.adapter(A), "start");
        afterPrecheck(() => mutate(id));
        at(SUN_1900, 60_000);
        await wakeAll(id);
        await until(() => built!.tasks.get(id)?.state === "WAITING_INPUT", "the hold");
        expect(spy).not.toHaveBeenCalled();
        expect(built!.tasks.get(id)).toMatchObject({ pause_kind: "intervention_required" });
        expect(attemptsOf(id)).toEqual([expect.objectContaining({ state: "dropped", exit_proof: "never_entered", reason: `provider entry refused: ${reason}` })]);
        // The evidence names the reason and the recommendation the deferral acted on.
        expect(refusals(id)).toEqual([expect.objectContaining({ reason, outcome: "held", at: "commit",
          window: expect.objectContaining({ start: SUN_1900, end: SUN_2300, estimatorVersion: "FAKE-estimator-1", evidenceRunIds: ["run_FAKE_1", "run_FAKE_2"] }) })]);
      });
    }

    it(`quota exhausted after the precheck: the commit refuses and the task re-parks with its bound, nothing runs (${path})`, async () => {
      await boot({ harness });
      const id = task("do the work");
      expect((await start(id, { assistantId: A, deferToWindow: true })).statusCode).toBe(202);
      const spy = vi.spyOn(built!.registry.adapter(A), "start");
      afterPrecheck(() => {
        db.prepare("INSERT INTO cooldowns (assistant_id, reason, until, created_at, kind, source, reset_provenance) VALUES (?, 'FAKE quota exhausted', ?, ?, 'provider-reset', 'provider', 'provider-reported')")
          .run(A, new Date(Date.now() + 3_600_000).toISOString(), new Date().toISOString());
      });
      at(SUN_1900, 60_000);
      await wakeAll(id);
      await until(() => (built!.scheduler.condition(id)?.generation ?? 0) > 1 && built!.tasks.get(id)?.state === "WAITING_RESOURCE", "the re-park");
      expect(spy).not.toHaveBeenCalled();
      expect(attemptsOf(id)).toEqual([expect.objectContaining({ state: "dropped", exit_proof: "never_entered", reason: "provider entry refused: quota_exhausted" })]);
      expect(built!.scheduler.condition(id)).toMatchObject({ state: "active", window: { start: SUN_1900, assistantId: A } });
    });
  }

  const early: Array<[string, (taskId: string) => void]> = [
    ["pending_approval", (id) => insertPendingApproval(id, false)],
    ...holds.filter(([r], i) => r !== "pending_approval" && i !== 2), // a rewritten assistant is honored at the route: the commit test covers it
  ];
  for (const [reason, mutate] of early) {
    it(`${reason} made before the window and across a restart: refused early at the route, nothing reserved runs`, async () => {
      await boot({ harness: true });
      const id = task("do the work");
      expect((await start(id, { assistantId: A, deferToWindow: true })).statusCode).toBe(202);
      await restart();
      mutate(id);
      const spy = vi.spyOn(built!.registry.adapter(A), "start");
      at(SUN_1900, 60_000);
      await wakeAll(id);
      await until(() => built!.tasks.get(id)?.state === "WAITING_INPUT", "the hold");
      expect(spy).not.toHaveBeenCalled();
      expect(runs(id).filter((r) => r.assistant_id === A && !r.id.startsWith("run_FAKE"))).toEqual([]);
      expect(refusals(id)).toEqual([expect.objectContaining({ reason, outcome: "held", at: "route" })]);
    });
  }

  it("positive control: with nothing changed the bounded start passes every recheck and enters its provider exactly once (both paths)", async () => {
    for (const harness of [true, false]) {
      await boot({ harness });
      const id = task("do the work");
      expect((await start(id, { assistantId: B, deferToWindow: true })).statusCode).toBe(202);
      const spy = vi.spyOn(built!.registry.adapter(B), "start");
      afterPrecheck(() => at(SUN_1900, 30 * 60_000));
      at(SUN_1900, 60_000);
      await wakeAll(id);
      await until(() => built!.tasks.get(id)?.state === "COMPLETED", "the start");
      expect(spy).toHaveBeenCalledTimes(1);
      expect(refusals(id)).toEqual([]);
      built!.scheduler.stop(); await built!.orchestrator.shutdown(); await built!.app.close(); built = undefined;
      stopExitWatches(db); db.close(); rmSync(home, { recursive: true, force: true });
      vi.restoreAllMocks();
    }
  });

  it("a stricter approval mode than recorded is not a refusal: the start runs under it", async () => {
    await boot({ harness: true });
    config.policy.approvalMode = "auto-approve";
    const id = task("do the work");
    expect((await start(id, { assistantId: A, deferToWindow: true })).statusCode).toBe(202);
    expect(windowOf(id)).toMatchObject({ approvalMode: "auto-approve" });
    config.policy.approvalMode = "prompt-on-escalation";
    at(SUN_1900, 60_000);
    await wakeAll(id);
    await until(() => built!.tasks.get(id)?.state === "COMPLETED", "the start");
    expect(refusals(id)).toEqual([]);
  });
});

/**
 * qcq-05b (packet section 3, "a bound, not a replacement"; test 9's last case): `POST /api/tasks/:id/wait/window`
 * bounds a task's existing wait. The wait keeps its kind and its own readiness; the window adds to it.
 */
describe("qcq-05b: bounding an existing wait", () => {
  const bound = (taskId: string, payload: Record<string, unknown> = {}, headers = auth()) =>
    built!.app.inject({ method: "POST", url: `/api/tasks/${taskId}/wait/window`, headers, payload });

  it("a dependency wait keeps waiting for its dependency, and once it is met still waits for the window; one start, on the confirmed assistant", async () => {
    await boot({ harness: true });
    const dep = task("the dependency [FAKE:APPROVAL]");
    const id = task("do the work");
    built!.scheduler.attach(id, { kind: "dependency", dependsOn: [dep] });
    const res = await bound(id, { assistantId: B });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ bounded: true, kind: "dependency", assistantId: B, window: { start: SUN_1900, end: SUN_2300, assistantId: B } });
    expect(built!.scheduler.condition(id)).toMatchObject({ kind: "dependency", dependsOn: [dep], window: { start: SUN_1900 } });
    expect(built!.scheduler.events(id).map((e) => e.type)).toContain("wait.bounded");

    // The dependency finishes on Thursday: the wait is met but the window is days away (the early check is live).
    rec = { action: "run-now" };
    expect((await start(dep, { assistantId: A })).statusCode).toBe(200);
    await until(() => pendingApproval(dep) !== undefined, "the dependency's approval");
    await built!.orchestrator.respondApproval(dep, pendingApproval(dep)!.id, true);
    await until(() => built!.tasks.get(dep)?.state === "COMPLETED", "the dependency");
    at("2026-12-04T08:00:00.000Z");
    await wakeAll(id);
    expect(runs(id)).toEqual([]);
    expect(built!.scheduler.condition(id)).toMatchObject({ state: "active", kind: "dependency" });

    at(SUN_1900, 60_000);
    await wakeAll(id);
    await until(() => built!.tasks.get(id)?.state === "COMPLETED", "the bounded start");
    expect(runs(id).map((r) => r.assistant_id)).toEqual([B]);
  });

  it("refuses what it must not change: no wait, an operator pause, an existing bound, a stale generation, the flag off, a narrow or estimate-only credential", async () => {
    await boot({ harness: true });
    const created = task("no wait yet");
    expect((await bound(created)).json()).toMatchObject({ reason: "invalid_state" });

    const id = task("do the work");
    const waitRow = built!.scheduler.attach(id, { kind: "time", notBefore: "2026-12-04T08:00:00.000Z" });
    expect((await bound(id, {}, credentialWith(["routing.read", "tasks.read"]))).statusCode).toBe(403);
    const narrow = await bound(id, {}, credentialWith(["tasks.start"]));
    expect(narrow.statusCode).toBe(403);
    expect(narrow.json()).toMatchObject({ reason: "narrow_credential" });
    expect((await bound(id, { generation: waitRow.generation + 5 })).json()).toMatchObject({ reason: "invalid_state" });
    config.windowing = { actOnRecommendation: false, windowMinSliceMs: 600_000 };
    expect((await bound(id)).json()).toMatchObject({ reason: "act_on_recommendation_off" });
    config.windowing = { actOnRecommendation: true, windowMinSliceMs: 600_000 };
    rec = { action: "wait-for-quota-reset" };
    expect((await bound(id)).json()).toMatchObject({ reason: "not_deferrable" });
    rec = { action: "run-in-window", start: SUN_1900, end: SUN_2300 };
    const first = await bound(id, { generation: waitRow.generation });
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json()).toMatchObject({ assistantId: A }); // the router's current choice, confirmed
    expect((await bound(id)).json()).toMatchObject({ reason: "invalid_state" });
    // Nothing above replaced the wait: same generation, same kind and instant.
    expect(built!.scheduler.condition(id)).toMatchObject({ generation: waitRow.generation, kind: "time", notBefore: "2026-12-04T08:00:00.000Z", state: "active" });

    // A task paused for an operator decision is never bounded.
    const paused = task("paused");
    built!.scheduler.attach(paused, { kind: "time", notBefore: "2026-12-04T08:00:00.000Z" });
    db.prepare("UPDATE tasks SET state = 'WAITING_INPUT', pause_kind = 'intervention_required' WHERE id = ?").run(paused);
    expect((await bound(paused)).json()).toMatchObject({ reason: "invalid_state" });
  });
});
