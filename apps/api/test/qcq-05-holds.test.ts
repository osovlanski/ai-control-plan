/**
 * #330 follow-up: drive window holds, quota re-parks, the provider-start queue,
 * and boot replay with the same Date-only clock and fake adapters as qcq-05-window.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AssistantId } from "@agent-plane/core";
import { credentialPath, readCredential } from "../src/auth/credential-file.js";
import { loadConfig, type ResolvedConfig } from "../src/config.js";
import { openDb, type Db } from "../src/db/index.js";
import { configureExitProofs, stopExitWatches } from "../src/modules/attempts.js";
import { FakeExitEvidence, setExitEvidence } from "../src/modules/exit-evidence.js";
import { StartSlots } from "../src/modules/harness/start-slots.js";
import type { TaskEstimate } from "../src/modules/run-estimate.js";
import { buildServer, type BuiltServer } from "../src/server.js";

const A = "fake-a" as AssistantId;
const B = "fake-b" as AssistantId;
const WINDOW_START = "2026-12-06T17:00:00.000Z";
const WINDOW_END = "2026-12-06T21:00:00.000Z";
const MIN_SLICE = 600_000;
const at = (iso: string, plusMs = 0) => vi.setSystemTime(Date.parse(iso) + plusMs);

let home: string;
let db: Db;
let config: ResolvedConfig;
let built: BuiltServer | undefined;

function plane() {
  if (!built) throw new Error("test plane is down");
  return built;
}

async function up(prepare?: (server: BuiltServer) => void) {
  const server = buildServer({ config, db });
  built = server;
  server.holdBoot();
  vi.spyOn(server.runEstimates, "forTask").mockImplementation((taskId, options) => ({
    taskId, advisory: true, routing: { chosen: options?.assistantId ?? A, ruleFired: "test", whatIf: true },
    estimate: { estimatorVersion: "FAKE-estimator-1", evidence: { cohort: "assistant", sampleSize: 3, runIds: ["run_FAKE_1", "run_FAKE_2", "run_FAKE_3"], missing: [] } },
    recommendation: { advisory: true, action: "run-in-window", startAt: WINDOW_START,
      window: { kind: "evening", start: WINDOW_START, end: WINDOW_END, localStart: "Sun 19:00", localEnd: "Sun 23:00" },
      expectedCompletion: null, speedWeight: 0.5, deadline: null, meetsDeadline: null, reasons: ["FAKE window"], unchanged: [] },
    policy: { timezone: "Asia/Jerusalem", eveningsAllowed: true, weekendsAllowed: false },
  }) as unknown as TaskEstimate);
  server.registry.init();
  await server.registry.syncAll();
  for (const id of [A, B]) Object.defineProperty(server.registry.adapter(id), "scopedSpawn", { value: true });
  const starts = {
    a: vi.spyOn(server.registry.adapter(A), "start"),
    b: vi.spyOn(server.registry.adapter(B), "start"),
  };
  prepare?.(server);
  await server.orchestrator.reconcileOnBoot();
  await server.scheduler.reconcileOnBoot();
  server.releaseBoot();
  return starts;
}

async function boot(harness: boolean, maxConcurrentProviderStarts?: number) {
  vi.useFakeTimers({ toFake: ["Date"] });
  at("2026-12-03T08:00:00.000Z");
  home = mkdtempSync(join(tmpdir(), "qcq-05-holds-"));
  config = loadConfig({ AGENT_PLANE_HOME: home });
  config.assistants = { [A]: { provider: "fake" }, [B]: { provider: "fake" } };
  config.scheduler = { ...config.scheduler, enabled: true, resources: {} };
  config.execution.harnessModes.single = harness;
  config.execution.maxConcurrentProviderStarts = maxConcurrentProviderStarts;
  config.policy.approvalMode = "prompt-on-escalation";
  config.windowing = { actOnRecommendation: true, windowMinSliceMs: MIN_SLICE };
  db = openDb(config.dbPath);
  setExitEvidence(db, new FakeExitEvidence());
  configureExitProofs(db, { watchMs: 5 });
  return up();
}

async function down() {
  if (!built) return;
  built.scheduler.stop();
  await built.orchestrator.shutdown();
  await built.app.close();
  built = undefined;
}

afterEach(async () => {
  await down();
  if (db?.open) {
    stopExitWatches(db);
    db.close();
  }
  if (home) rmSync(home, { recursive: true, force: true });
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function post(taskId: string, action: "start" | "handoff", payload: Record<string, unknown>) {
  const secret = readCredential(credentialPath(config.dir)).secrets[0]!.secret;
  return plane().app.inject({ method: "POST", url: `/api/tasks/${taskId}/${action}`,
    headers: { authorization: `Bearer ${secret}` }, payload });
}

async function defer() {
  const id = plane().tasks.create({ goal: "do the deferred work" }).taskId;
  const response = await post(id, "start", { assistantId: B, deferToWindow: true });
  expect(response.statusCode, response.body).toBe(202);
  expect(response.json()).toMatchObject({ window: { start: WINDOW_START, end: WINDOW_END, assistantId: B } });
  return id;
}

// Use an ended session so the approval is the only blocker and there is no live execution owner.
function pendApproval(id: string) {
  const runId = `run_FAKE_approval_${id}`;
  const approvalId = `apr_FAKE_${id}`;
  const now = new Date().toISOString();
  db.prepare("INSERT INTO runs (id, task_id, assistant_id, state, started_at, ended_at) VALUES (?, ?, ?, 'CANCELLED', ?, ?)").run(runId, id, A, now, now);
  db.prepare("INSERT INTO approvals (id, session_id, provider_request_id, state, created_at, updated_at) VALUES (?, ?, 'FAKE-request', 'pending', ?, ?)").run(approvalId, runId, now, now);
  return () => db.prepare("UPDATE approvals SET state = 'answered', decision = 'approved' WHERE id = ?").run(approvalId);
}

function wake(taskId: string) {
  const scheduler = plane().scheduler;
  return scheduler.wake(taskId, scheduler.condition(taskId)!.generation, "timer");
}

const state = (id: string) => plane().tasks.get(id)?.state;
const refusals = (id: string) => plane().scheduler.events(id).filter((event) => event.type === "window.refused").map((event) => event.payload);
const attempts = (id: string) => db.prepare("SELECT state, exit_proof, reason FROM execution_attempts WHERE task_id = ?").all(id) as {
  state: string; exit_proof: string | null; reason: string | null;
}[];

async function until(ready: () => boolean, label: string) {
  const deadline = performance.now() + 4000;
  while (!ready()) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
    vi.setSystemTime(Date.now() + 5);
  }
}

function expectStarts(starts: Awaited<ReturnType<typeof up>>, onB: number) {
  expect(starts.a).not.toHaveBeenCalled();
  expect(starts.b).toHaveBeenCalledTimes(onB);
}

function expectHeld(id: string, at: "route" | "commit") {
  expect(plane().tasks.get(id)).toMatchObject({ state: "WAITING_INPUT", pause_kind: "intervention_required" });
  expect(plane().scheduler.dispatches(id).map((d) => d.phase)).not.toContain("reserved");
  expect(refusals(id)).toEqual([expect.objectContaining({ reason: "pending_approval", outcome: "held", at })]);
}

describe.each([["Harness", true], ["legacy", false]] as const)("%s window holds and replay", (_path, harness) => {
  it("Q1 keeps the approval hold through restart and ticks until an operator hands off", async () => {
    const starts = await boot(harness);
    const id = await defer();
    const clear = pendApproval(id);
    at(WINDOW_START, 60_000);
    await wake(id);
    expectHeld(id, "route");
    expectStarts(starts, 0);

    await down();
    const restarted = await up();
    await plane().scheduler.tick();
    expectHeld(id, "route");
    expectStarts(restarted, 0);
    expect(clear().changes).toBe(1);
    await plane().scheduler.tick();
    expectHeld(id, "route");

    const start = await post(id, "start", { assistantId: B });
    expect(start.statusCode, start.body).toBe(409);
    expect(start.json()).toMatchObject({ reason: "invalid_state", currentState: "WAITING_INPUT" });
    expectStarts(restarted, 0);
    const handoff = await post(id, "handoff", { to: B });
    expect(handoff.statusCode, handoff.body).toBe(200);
    await until(() => state(id) === "COMPLETED", "handoff completion");
    await plane().scheduler.tick();
    expectStarts(restarted, 1);
  });

  it("Q2 preserves the bound through a provider reset and runs only on the confirmed assistant", async () => {
    const starts = await boot(harness);
    const id = await defer();
    const bound = plane().scheduler.condition(id)!.window;
    const reset = "2026-12-06T18:00:00.000Z";
    db.prepare("INSERT INTO cooldowns (assistant_id, reason, until, created_at, kind, source, reset_provenance) VALUES (?, 'FAKE quota exhausted', ?, ?, 'provider-reset', 'provider', 'provider-reported')")
      .run(B, reset, new Date().toISOString());

    at(WINDOW_START, 60_000);
    await wake(id);
    expect(state(id)).toBe("WAITING_RESOURCE");
    expect(plane().scheduler.condition(id)).toMatchObject({ generation: 2, state: "active" });
    expect(plane().scheduler.condition(id)?.window).toEqual(bound);
    expect(refusals(id)).toEqual([expect.objectContaining({ reason: "quota_exhausted", outcome: "reparked", at: "route" })]);
    at(reset, -1);
    await plane().scheduler.tick();
    await wake(id);
    expect(state(id)).toBe("WAITING_RESOURCE");
    expectStarts(starts, 0);

    at(reset);
    await plane().scheduler.tick();
    await until(() => state(id) === "COMPLETED", "the start after reset");
    await plane().scheduler.tick();
    expectStarts(starts, 1);
  });

  it.each(["before boot", "during preparation", "none"] as const)("replays a routed reservation with an approval timing of %s", async (approval) => {
    const starts = await boot(harness);
    const id = await defer();
    const crash = new Error("FAKE crash after the routing transaction");
    vi.spyOn(plane().orchestrator, "recompose").mockRejectedValueOnce(crash);
    at(WINDOW_START, 60_000);
    await expect(wake(id)).rejects.toBe(crash);
    const [reserved] = plane().scheduler.dispatches(id);
    expect(reserved).toMatchObject({ phase: "reserved", routing_decision_id: expect.any(Number) });
    expect(db.prepare("SELECT chosen_assistant_id FROM routing_decisions WHERE id = ?").get(reserved!.routing_decision_id))
      .toEqual({ chosen_assistant_id: B });
    expectStarts(starts, 0);
    await down();

    if (approval === "before boot") pendApproval(id);
    let phaseAtBootTick: string | undefined;
    const replayStarts = await up((server) => {
      const tick = server.scheduler.tick.bind(server.scheduler);
      vi.spyOn(server.scheduler, "tick").mockImplementationOnce(() => {
        // By boot's first tick, replay must have acted on the reservation itself.
        phaseAtBootTick = server.scheduler.dispatches(id)[0]?.phase;
        return tick();
      });
      if (approval !== "during preparation") return;
      const startTask = server.orchestrator.startTask.bind(server.orchestrator);
      vi.spyOn(server.orchestrator, "startTask").mockImplementationOnce(async (taskId, assistantId, options = {}) =>
        startTask(taskId, assistantId, { ...options, beforeStart: async () => {
          await options.beforeStart?.();
          pendApproval(id);
        } }));
    });

    expect(phaseAtBootTick).toBeDefined();
    expect(phaseAtBootTick).not.toBe("reserved");
    if (approval === "none") {
      await until(() => state(id) === "COMPLETED", "boot replay completion");
      expect(refusals(id)).toEqual([]);
    } else {
      await until(() => state(id) === "WAITING_INPUT", "boot replay hold");
      expectHeld(id, approval === "before boot" ? "route" : "commit");
    }
    await plane().scheduler.tick();
    expectStarts(replayStarts, approval === "none" ? 1 : 0);
    expect(plane().scheduler.dispatches(id)).toEqual([
      expect.objectContaining({ dispatch_id: reserved!.dispatch_id, routing_decision_id: reserved!.routing_decision_id }),
    ]);
  });
});

describe("r3 Harness provider-start slot", () => {
  // The legacy path has no provider-start slot. The cap is enforced by the Harness session runner.
  it.each(["recommendation_window_closed", "pending_approval", "unchanged"] as const)("rechecks the deferred start after the slot opens: %s", async (reason) => {
    const starts = await boot(true, 1);
    const acquired = vi.spyOn(StartSlots.prototype, "acquire");
    const id = await defer();
    const holder = plane().tasks.create({ goal: "hold the provider-start slot" }).taskId;
    const adapter = plane().registry.adapter(A);
    const events = adapter.events.bind(adapter);
    let releaseFirstEvent!: () => void;
    const firstEvent = new Promise<void>((resolve) => { releaseFirstEvent = resolve; });
    vi.spyOn(adapter, "events").mockImplementationOnce(async function* (handle) {
      await firstEvent;
      yield* events(handle);
    });

    at(WINDOW_END, -MIN_SLICE - 500);
    let waking: ReturnType<typeof wake> | undefined;
    try {
      const start = await post(holder, "start", { assistantId: A });
      expect(start.statusCode, start.body).toBe(200);
      await until(() => starts.a.mock.calls.length === 1, "the holder's provider entry");
      waking = wake(id);
      await until(() => acquired.mock.calls.length === 2, "the deferred session to request the occupied slot");
      expect(starts.b).not.toHaveBeenCalled();
      expect(attempts(id)).toEqual([expect.objectContaining({ state: "held" })]);

      if (reason === "recommendation_window_closed") at(WINDOW_END, -MIN_SLICE);
      if (reason === "pending_approval") pendApproval(id);
    } finally {
      releaseFirstEvent();
      await waking;
    }

    await until(() => state(holder) === "COMPLETED", "the slot holder's completion");
    if (reason === "unchanged") {
      await until(() => state(id) === "COMPLETED", "the queued start");
      expect(refusals(id)).toEqual([]);
      expect(starts.b).toHaveBeenCalledTimes(1);
    } else {
      await until(() => attempts(id).some((attempt) => attempt.state === "dropped"), "the queued attempt's refusal");
      expect(attempts(id)).toEqual([expect.objectContaining({
        state: "dropped", exit_proof: "never_entered", reason: `provider entry refused: ${reason}`,
      })]);
      expect(starts.b).not.toHaveBeenCalled();
    }
    expect(starts.a).toHaveBeenCalledTimes(1);
  });
});
