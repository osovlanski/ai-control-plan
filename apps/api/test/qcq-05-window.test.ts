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
import { configureExitProofs, stopExitWatches } from "../src/modules/attempts.js";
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

describe("qcq-05 test 10: the commit is the authoritative window recheck", () => {
  for (const harness of [true, false]) {
    it(`the window closes between the wake and the commit: refused before provider entry, the task re-plans (${harness ? "Harness" : "legacy"})`, async () => {
      await boot({ harness });
      const id = task("do the work");
      expect((await start(id, { assistantId: A, deferToWindow: true })).statusCode).toBe(202);
      const spy = vi.spyOn(built!.registry.adapter(A), "start");
      // After W, R and the early check, inside preparation: the clock crosses the window's last slice.
      const recompose = built!.orchestrator.recompose.bind(built!.orchestrator);
      vi.spyOn(built!.orchestrator, "recompose").mockImplementationOnce(async (...args: Parameters<typeof recompose>) => { at(SUN_2300, -60_000); return recompose(...args); });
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
      const recompose = built!.orchestrator.recompose.bind(built!.orchestrator);
      vi.spyOn(built!.orchestrator, "recompose").mockImplementationOnce(async (...args: Parameters<typeof recompose>) => { at(SUN_1900, 30 * 60_000); return recompose(...args); });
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

  it("composition overrides beyond the assistant cannot be deferred: refused, nothing written", async () => {
    await boot({ harness: true });
    const id = task("do the work");
    const res = await start(id, { assistantId: A, deferToWindow: true, overrides: { skills: { add: [] } } });
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toMatchObject({ reason: "overrides_not_deferrable" });
    expect(built!.tasks.get(id)?.state).toBe("CREATED");
    expect(built!.scheduler.condition(id)).toBeUndefined();
  });
});
