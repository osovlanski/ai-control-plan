/**
 * Phase 3 — SessionRunner over the fake adapter (§12 layer 3). Covers the
 * required lifecycle matrix: success, approval pause/resume, denied approval,
 * cancellation, timeout, reroute yield, provider-failure normalization,
 * duplicate-execution prevention, workspace rejection, successful-execution +
 * failed-verification (H-I6), and restart recovery of a finished session.
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AgentAdapter,
  AssistantId,
  CapabilityManifest,
  ExecutionRequest,
  NormalizedEvent,
  RunHandle,
  RunId,
  RunSpec,
  TaskId,
  ToolGateVerdict,
} from "@agent-plane/core";
import { FakeAdapter, type FakeScript } from "@agent-plane/adapters";
import { openDb, type Db } from "../../src/db/index.js";
import { CheckpointService } from "../../src/modules/checkpoint.js";
import { TaskStore } from "../../src/modules/tasks.js";
import { ApprovalService } from "../../src/modules/harness/approval-service.js";
import { EventRecorder } from "../../src/modules/harness/event-recorder.js";
import { HandoffService } from "../../src/modules/harness/handoff.js";
import { SessionRunner, type RunnerDeps, type ToolGateInput } from "../../src/modules/harness/session-runner.js";
import { SessionStore } from "../../src/modules/harness/session-store.js";
import { WorkspaceAuthority } from "../../src/modules/harness/workspace-authority.js";
import {
  VerificationProviderRegistry,
  type VerificationProvider,
} from "../../src/modules/harness/verification-providers.js";
import { VerificationStore } from "../../src/modules/harness/verification-store.js";
import { VerificationCoordinator } from "../../src/modules/verification-coordinator.js";
import { until } from "../helpers/wait.js";

let dir: string;
let db: Db;
let store: SessionStore;
let startCount: number;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "harness-runner-"));
  db = openDb(join(dir, "t.db"));
  db.prepare("INSERT INTO assistants (id, provider) VALUES ('a1','fake')").run();
  db.prepare("INSERT INTO tasks (id, goal, envelope, created_at, updated_at) VALUES ('AG-1','g','{}','t','t'), ('AG-2','g','{}','t','t')").run();
  store = new SessionStore(db);
  startCount = 0;
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const MANIFEST: CapabilityManifest = {
  assistantId: "a1" as AssistantId,
  provider: "fake",
  core: {
    models: [{ id: "fake-1" }],
    canResume: true,
    canMcp: false,
    supportsMidRunInput: true,
    reportsUsage: true,
    reportsLimits: true,
    execution: { shell: true, filesystem: true, web: "no" },
    auth: { state: "ok" },
  },
  harness: {
    usageAccounting: "delta",
    toolGating: "none",
    approvalRelay: true,
    processIsolation: "none",
  },
  providerDetail: {},
  evidence: { source: "runtime-probe", observedAt: "t" },
};

/** Counts adapter.start calls so duplicate-execution prevention is observable. */
function countingFake(script?: FakeScript): AgentAdapter {
  const fake = new FakeAdapter("a1" as AssistantId, script);
  const realStart = fake.start.bind(fake);
  fake.start = async (spec) => {
    startCount += 1;
    return realStart(spec);
  };
  return fake;
}

function deps(adapter: AgentAdapter, over: Partial<RunnerDeps> = {}): RunnerDeps {
  return {
    store,
    recorder: new EventRecorder(db),
    approvals: new ApprovalService(db),
    checkpoints: { create: async () => ({ id: `ckpt_${Math.random().toString(36).slice(2)}`, gitRef: null }) },
    registry: { adapter: () => adapter, manifest: () => MANIFEST },
    softThresholdPct: 80,
    approvalPollMs: 5,
    ...over,
  };
}

function request(over: Partial<ExecutionRequest> = {}): ExecutionRequest {
  return {
    schemaVersion: 1,
    executionRequestId: "erq_1",
    taskId: "AG-1" as TaskId,
    attempt: 1,
    assistantId: "a1" as AssistantId,
    routingDecisionRef: "rd_1",
    runSpec: {
      taskId: "AG-1" as TaskId,
      prompt: "do the thing",
      workdir: dir,
      permissionPolicy: { mode: "auto-approve" },
      env: { redactionRules: [], maxRuntimeMs: 60_000 },
    },
    policy: {
      budget: { enforcement: "advisory" },
      timeout: { hardMs: 60_000 },
      approval: { mode: "auto-approve" },
      tools: { mode: "audit" },
      checkpoint: { onSoftLimit: true },
      // Default: no workspace authority in `deps`, so `ambient` is the honest
      // achievable tier. Tests that wire an authority or need a stricter tier
      // override `policy.isolation`.
      isolation: { required: "ambient" },
    },
    context: {},
    verification: [],
    origin: { kind: "fresh" },
    ...over,
  };
}

const sessionOf = () => store.forRequest("erq_1")!.sessionId as string;
const events = (sid: string) =>
  db.prepare("SELECT type, payload FROM events WHERE run_id = ? ORDER BY seq").all(sid) as Array<{
    type: string;
    payload: string | null;
  }>;
const waitFor = (pred: () => boolean) => until(pred, "the condition");

/** qcq-04a: the execution attempt bound to a session. */
const attemptOf = (sessionId: string) =>
  db.prepare("SELECT state, exit_proof, entered_at, kind, candidate_slot, reason FROM execution_attempts WHERE session_id = ?").get(sessionId) as
    { state: string; exit_proof: string | null; entered_at: string | null; kind: string; candidate_slot: number; reason: string } | undefined;

describe("happy path", () => {
  it("runs to COMPLETED, persists one result, and accumulates telemetry", async () => {
    const runner = new SessionRunner(deps(countingFake()));
    const result = await runner.run(request());

    expect(result.outcome).toBe("completed");
    expect(result.terminalState).toBe("COMPLETED");
    expect(result.verification).toBeUndefined();
    expect(result.usage).toMatchObject({ inputTokens: 1200, outputTokens: 450, accounting: "delta" });

    const sid = sessionOf();
    expect(store.get(sid)!.state).toBe("COMPLETED");
    expect(store.result(sid)).toEqual(result);
    const types = events(sid).map((e) => e.type);
    expect(types[0]).toBe("run.started");
    expect(types).toContain("run.ended");
  });
});

describe("guard telemetry", () => {
  it("co-commits the triggering event, the guard.decision audit event and the pending directive", async () => {
    const script: FakeScript = {
      ok: true,
      events: [
        { type: "usage.updated", summary: "usage", payload: { inputTokens: 900, outputTokens: 0 } },
        { type: "message", summary: "done", payload: { text: "done" } },
      ],
    };
    const runner = new SessionRunner(deps(countingFake(script)));
    await runner.run(request({ policy: { ...request().policy, budget: { enforcement: "advisory", maxTokens: 1000 } } }));

    const rows = events(sessionOf());
    const guardEv = rows.find((e) => e.type === "guard.decision");
    expect(JSON.parse(guardEv!.payload!)).toMatchObject({ guard: "budget", directive: "checkpoint" });

    const directive = db
      .prepare("SELECT guard, status, event_seq FROM guard_directives WHERE session_id = ?")
      .get(sessionOf()) as { guard: string; status: string; event_seq: number };
    expect(directive.guard).toBe("budget");
    expect(directive.status).toBe("applied"); // flipped from pending after the action
    // event_seq points at the usage.updated that triggered it
    const usageSeq = db
      .prepare("SELECT seq FROM events WHERE run_id = ? AND type = 'usage.updated'")
      .get(sessionOf()) as { seq: number };
    expect(directive.event_seq).toBe(usageSeq.seq);
  });
});

describe("time-based guards while the stream is stalled", () => {
  it("a heartbeat tick fires the hard timeout even with no further provider events", async () => {
    // An adapter that yields one event then hangs forever.
    const hanging: AgentAdapter = {
      id: "a1" as AssistantId,
      describe: async () => MANIFEST,
      start: async () => ({ runId: "h1", assistantId: "a1" as AssistantId }),
      resume: async () => ({ runId: "h1", assistantId: "a1" as AssistantId }),
      events: async function* () {
        yield { runId: "h1" as RunId, ts: new Date().toISOString(), type: "run.started", summary: "started" };
        await new Promise(() => {}); // hang
      },
      cancel: async () => {},
    };
    const runner = new SessionRunner(deps(hanging, { approvalPollMs: 5 }));
    const result = await runner.run(request({ policy: { ...request().policy, timeout: { hardMs: 30 } } }));
    expect(result.outcome).toBe("timed_out");
    expect(result.terminalState).toBe("TIMED_OUT");
  });
});

describe("a finished run whose provider process lingers (G15 fourth run: a background pnpm test held the session open for 19 minutes)", () => {
  const lingering = (): AgentAdapter => ({
    id: "a1" as AssistantId,
    describe: async () => MANIFEST,
    start: async () => ({ runId: "l1", assistantId: "a1" as AssistantId }),
    resume: async () => ({ runId: "l1", assistantId: "a1" as AssistantId }),
    events: async function* () {
      const ts = () => new Date().toISOString();
      yield { runId: "l1" as RunId, ts: ts(), type: "run.started", summary: "started" };
      yield { runId: "l1" as RunId, ts: ts(), type: "run.ended", summary: "Run completed", payload: { ok: true } };
      await new Promise(() => {}); // the stream never closes: a background child holds the process
    },
    cancel: async () => {},
  });

  it("settles from run.ended after the grace instead of waiting for the hard timeout", async () => {
    const runner = new SessionRunner(deps(lingering(), { approvalPollMs: 5, endedGraceMs: 40 }));
    const t0 = Date.now();
    const result = await runner.run(request({ policy: { ...request().policy, timeout: { hardMs: 60_000 } } }));
    expect(result.outcome).toBe("completed");
    expect(Date.now() - t0).toBeLessThan(5_000);
  });
});

const promptOnEscalation = (): Partial<ExecutionRequest> => ({
  policy: { ...request().policy, approval: { mode: "prompt-on-escalation" } },
});

describe("heartbeat outliving its store (eval-harness-style early close)", () => {
  it("a tick that arrives after the db is closed does not throw or crash", async () => {
    // An adapter that hangs forever, so the heartbeat keeps firing well past
    // any single tick — no `timeout.hardMs` trip, so nothing besides the
    // heartbeat itself ever touches the store again after close().
    const hanging: AgentAdapter = {
      id: "a1" as AssistantId,
      describe: async () => MANIFEST,
      start: async () => ({ runId: "h2", assistantId: "a1" as AssistantId }),
      resume: async () => ({ runId: "h2", assistantId: "a1" as AssistantId }),
      events: async function* () {
        yield { runId: "h2" as RunId, ts: new Date().toISOString(), type: "run.started", summary: "started" };
        await new Promise(() => {}); // hang
      },
      cancel: async () => {},
    };
    const rejections: unknown[] = [];
    const onUnhandled = (err: unknown) => rejections.push(err);
    process.on("unhandledRejection", onUnhandled);
    try {
      const runner = new SessionRunner(deps(hanging, { approvalPollMs: 5 }));
      runner.run(request({ policy: { ...request().policy, timeout: { hardMs: 10_000 } } })).catch(() => {});
      await waitFor(() => store.forRequest("erq_1")?.state === "RUNNING");
      db.close(); // simulate a caller (eval harness) tearing down while still RUNNING
      await new Promise((r) => setTimeout(r, 60)); // several heartbeat intervals (5ms * 5) past close
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
    expect(rejections).toEqual([]);
  });
});

describe("approval pause / resume", () => {
  it("does NOT pause under auto-approve — it answers yes and runs to COMPLETED", async () => {
    const runner = new SessionRunner(deps(countingFake({ ok: true, events: defaultBody(), approvalAfter: 1 })));
    const result = await runner.run(request()); // default policy is auto-approve
    expect(result.outcome).toBe("completed");
    // No durable approvals row was created — the answer went straight to the adapter.
    const count = db.prepare("SELECT COUNT(*) c FROM approvals WHERE session_id = ?").get(sessionOf()) as { c: number };
    expect(count.c).toBe(0);
  });

  it("pauses on approval.requested and resumes to COMPLETED when approved (prompt-on-escalation)", async () => {
    const runner = new SessionRunner(deps(countingFake({ ok: true, events: defaultBody(), approvalAfter: 1 })));
    const done = runner.run(request(promptOnEscalation()));

    await waitFor(() => store.forRequest("erq_1")?.state === "AWAITING_APPROVAL");
    const sid = sessionOf();
    const approvals = new ApprovalService(db);
    const prq = approvals.pending(sid)[0]!.providerRequestId;
    approvals.answer(sid, prq, "approved", "user:alice");

    const result = await done;
    expect(result.outcome).toBe("completed");
    expect(approvals.get(sid, prq)!.state).toBe("delivered");
  });

  it("a denied approval ends FAILED and non-retryable (no failover)", async () => {
    const runner = new SessionRunner(deps(countingFake({ ok: true, events: defaultBody(), approvalAfter: 1 })));
    const done = runner.run(request(promptOnEscalation()));
    await waitFor(() => store.forRequest("erq_1")?.state === "AWAITING_APPROVAL");
    const sid = sessionOf();
    const approvals = new ApprovalService(db);
    approvals.answer(sid, approvals.pending(sid)[0]!.providerRequestId, "denied", "user");

    const result = await done;
    expect(result.outcome).toBe("failed");
    expect(result.failure).toMatchObject({ kind: "provider_fault", retryable: false });
  });
});

describe("a remembered approval still asks", () => {
  // Three calls of one command; the first is approved for the whole run.
  const twice = () => request({ ...promptOnEscalation(), context: { scratchPath: dir }, runSpec: { ...request().runSpec, prompt: "[FAKE:BASH:npm test] [FAKE:BASH:npm test]" } });
  const pendingRow = async (nth: number) => {
    const approvals = new ApprovalService(db);
    await waitFor(() => store.forRequest("erq_1")?.state === "AWAITING_APPROVAL" &&
      (db.prepare("SELECT COUNT(*) c FROM approvals").get() as { c: number }).c === nth && approvals.pending(sessionOf()).length === 1);
    return { approvals, row: approvals.pending(sessionOf())[0]! };
  };

  it("while the workspace admits no new permission", async () => {
    const done = new SessionRunner(deps(countingFake({ ok: true, events: defaultBody() }), { approvalsHeld: () => true })).run(twice());
    const first = await pendingRow(1);
    first.approvals.answer(sessionOf(), first.row.providerRequestId, "approved", "user", { remember: true });
    const second = await pendingRow(2);
    second.approvals.answer(sessionOf(), second.row.providerRequestId, "approved", "user");
    expect((await done).outcome).toBe("completed");
  });

  it("when the applied tool gate prompts, and such a prompt is never offered as always", async () => {
    const toolGate = { mode: "applied", evaluate: async () => ({ outcome: "prompt", reason: "floor" }) } as unknown as RunnerDeps["toolGate"];
    const done = new SessionRunner(deps(countingFake({ ok: true, events: defaultBody() }), { toolGate })).run(twice());
    for (const nth of [1, 2]) {
      const { approvals, row } = await pendingRow(nth);
      expect(row.grantKey).toBeNull();
      approvals.answer(sessionOf(), row.providerRequestId, "approved", "user");
    }
    expect((await done).outcome).toBe("completed");
  });
});

describe("A4: approval waits pause the run clock", () => {
  // The runner's injected clock: the human wait is simulated by moving it, not by sleeping.
  let nowMs: number;
  const clocked = (adapter: AgentAdapter) => deps(adapter, { now: () => new Date(nowMs) });
  const limited = (approvalWaitMs?: number): Partial<ExecutionRequest> => ({
    policy: {
      ...request().policy,
      approval: { mode: "prompt-on-escalation" },
      timeout: { hardMs: 1_000, ...(approvalWaitMs !== undefined ? { approvalWaitMs } : {}) },
    },
  });
  const phase = (sid: string, note: string) =>
    events(sid).filter((e) => e.type === "phase" && e.payload?.includes(`"note":"${note}"`)).map((e) => JSON.parse(e.payload!) as Record<string, unknown>);
  beforeEach(() => { nowMs = 1_800_000_000_000; });

  it("a run waiting twice its limit on an approval survives, then completes", async () => {
    const runner = new SessionRunner(clocked(countingFake({ ok: true, events: defaultBody(), approvalAfter: 1 })));
    const done = runner.run(request(limited(10_000)));
    await waitFor(() => store.forRequest("erq_1")?.state === "AWAITING_APPROVAL");
    const sid = sessionOf();
    nowMs += 2_000; // twice hardMs, all of it awaiting the human
    await new Promise((r) => setTimeout(r, 30)); // several approval polls and heartbeats at the new time
    expect(store.forRequest("erq_1")?.state).toBe("AWAITING_APPROVAL");
    const approvals = new ApprovalService(db);
    const prq = approvals.pending(sid)[0]!.providerRequestId;
    approvals.answer(sid, prq, "approved", "user:itay");
    const result = await done;
    expect(result.outcome).toBe("completed");
    expect(approvals.get(sid, prq)!.state).toBe("delivered");
    expect(phase(sid, "approval_wait_paused")[0]).toMatchObject({ waitedMs: 2_000, pausedMs: 2_000, approvalWaitMs: 10_000 });
  });

  it("without an allowance the same wait counts against the limit, as before", async () => {
    const runner = new SessionRunner(clocked(countingFake({ ok: true, events: defaultBody(), approvalAfter: 1 })));
    const done = runner.run(request(limited()));
    await waitFor(() => store.forRequest("erq_1")?.state === "AWAITING_APPROVAL");
    nowMs += 2_000;
    const result = await done;
    expect(result.outcome).toBe("cancelled");
  });

  it("a forgotten approval hits the approval-wait limit: expired, run cancelled, nothing approved", async () => {
    const sent: Array<{ approved: boolean }> = [];
    const fake = countingFake({ ok: true, events: defaultBody(), approvalAfter: 1 });
    const realSend = fake.send!.bind(fake);
    fake.send = async (h, input) => { if (input.kind === "approval") sent.push({ approved: input.approved }); return realSend(h, input); };
    const runner = new SessionRunner(clocked(fake));
    const done = runner.run(request(limited(500)));
    await waitFor(() => store.forRequest("erq_1")?.state === "AWAITING_APPROVAL");
    const sid = sessionOf();
    nowMs += 600;
    const result = await done;
    expect(result.outcome).toBe("cancelled");
    expect(result.terminalState).toBe("CANCELLED");
    const row = db.prepare("SELECT state, decision FROM approvals WHERE session_id = ?").get(sid) as { state: string; decision: string | null };
    expect(row).toEqual({ state: "expired", decision: null });
    expect(sent.filter((s) => s.approved)).toEqual([]);
    expect(phase(sid, "approval_wait_expired")[0]).toMatchObject({ waitedMs: 600, approvalWaitMs: 500 });
  });

  it("the paused time moves the hard deadline only by what the allowance covered", async () => {
    const runner = new SessionRunner(clocked(countingFake({ ok: true, events: defaultBody(), approvalAfter: 1 })));
    const done = runner.run(request(limited(300)));
    await waitFor(() => store.forRequest("erq_1")?.state === "AWAITING_APPROVAL");
    const sid = sessionOf();
    nowMs += 250; // inside the allowance: answered in time
    const approvals = new ApprovalService(db);
    approvals.answer(sid, approvals.pending(sid)[0]!.providerRequestId, "approved", "user:itay");
    expect((await done).outcome).toBe("completed");
    expect(phase(sid, "approval_wait_paused")[0]).toMatchObject({ waitedMs: 250, pausedMs: 250 });
  });
});

describe("cancellation", () => {
  it("honors a durable cancel intent raised while AWAITING_APPROVAL", async () => {
    const runner = new SessionRunner(deps(countingFake({ ok: true, events: defaultBody(), approvalAfter: 1 })));
    const done = runner.run(request(promptOnEscalation()));
    await waitFor(() => store.forRequest("erq_1")?.state === "AWAITING_APPROVAL");
    store.requestCancel(sessionOf());

    const result = await done;
    expect(result.outcome).toBe("cancelled");
    expect(result.terminalState).toBe("CANCELLED");
    expect(result.cancellation).toMatchObject({ requestedBy: "plane" });
  });
});

describe("timeout", () => {
  it("cancels on the hard deadline and reports TIMED_OUT", async () => {
    const script: FakeScript = { ok: true, delayMs: 25, events: defaultBody() };
    const runner = new SessionRunner(deps(countingFake(script)));
    const result = await runner.run(request({ policy: { ...request().policy, timeout: { hardMs: 1 } } }));
    expect(result.outcome).toBe("timed_out");
    expect(result.terminalState).toBe("TIMED_OUT");
    expect(result.failure).toMatchObject({ kind: "timeout" });
  });
});

describe("reroute yield (H-I1)", () => {
  it("yields a structured RerouteRequest when evidence says the route is unsuitable", async () => {
    const script: FakeScript = {
      ok: false,
      events: [{ type: "error", summary: "no vision capability", payload: { kind: "capability_missing" } }],
    };
    const runner = new SessionRunner(deps(countingFake(script)));
    const result = await runner.run(request());

    expect(result.outcome).toBe("yielded");
    expect(result.terminalState).toBe("YIELDED");
    expect(result.yield?.kind).toBe("reroute");
    const detail = result.yield!.detail as { reason: string; evidence: unknown[]; suggestion?: unknown };
    expect(detail.reason).toBe("capability_missing");
    expect(detail.evidence.length).toBeGreaterThan(0);
    expect(detail.suggestion).toBeUndefined();
  });

  it("carries a checkpointId the plane can resolve to the assembled envelope (§8)", async () => {
    const tasks = new TaskStore(db);
    const checkpoints = new CheckpointService(db, tasks);
    const handoffSvc = new HandoffService(db);
    const script: FakeScript = {
      ok: false,
      events: [{ type: "error", summary: "model cannot do this", payload: { kind: "model_unsuitable" } }],
    };
    const runner = new SessionRunner(
      deps(countingFake(script), { checkpoints, handoff: handoffSvc }),
    );
    const result = await runner.run(request());

    expect(result.yield?.kind).toBe("reroute");
    const detail = result.yield!.detail as { checkpointId?: string; envelopeId?: never };
    expect(detail).not.toHaveProperty("envelopeId"); // §8: reroute carries no envelope id
    expect(detail.checkpointId).toBeTruthy();

    const found = handoffSvc.byCheckpoint(detail.checkpointId!);
    expect(found).toHaveLength(1);
    expect(found[0]!.state).toBe("ready");
    expect(handoffSvc.bySourceSession(sessionOf())[0]!.id).toBe(found[0]!.id);
  });
});

describe("provider failure normalization", () => {
  it("maps an auth error on start() to failure.kind auth", async () => {
    const throwing: AgentAdapter = {
      id: "a1" as AssistantId,
      describe: async () => MANIFEST,
      start: async () => {
        throw new Error("auth token expired");
      },
      resume: async () => {
        throw new Error("nope");
      },
      events: () => (async function* () {})(),
      cancel: async () => {},
    };
    const result = await new SessionRunner(deps(throwing)).run(request());
    expect(result.outcome).toBe("failed");
    expect(result.failure).toMatchObject({ kind: "auth", retryable: false });
  });

  it("maps a mid-stream error event to a retryable provider_fault", async () => {
    const script: FakeScript = { ok: false, events: [{ type: "error", summary: "provider crashed" }] };
    const result = await new SessionRunner(deps(countingFake(script))).run(request());
    expect(result.outcome).toBe("failed");
    expect(result.failure).toMatchObject({ kind: "provider_fault", retryable: true });
  });

  it("normalizes auth_failed to FAILED(auth), NOT a reroute yield", async () => {
    const script: FakeScript = { ok: false, events: [{ type: "error", summary: "token expired", payload: { kind: "auth_failed" } }] };
    const result = await new SessionRunner(deps(countingFake(script))).run(request());
    expect(result.outcome).toBe("failed");
    expect(result.failure).toMatchObject({ kind: "auth", retryable: false });
  });

  it("prefers an adapter's embedded ExecutionFailure when present", async () => {
    const script: FakeScript = {
      ok: false,
      events: [{ type: "error", summary: "quota", payload: { failure: { kind: "quota", retryable: true, message: "5h window" } } }],
    };
    const result = await new SessionRunner(deps(countingFake(script))).run(request());
    expect(result.failure).toMatchObject({ kind: "quota", retryable: true, message: "5h window" });
  });
});

describe("RunSpec gate + idempotency key (§6)", () => {
  it("passes toolPolicy, the idempotency key and the plane's session id to the adapter", async () => {
    let seen: unknown;
    const fake = new FakeAdapter("a1" as AssistantId);
    const realStart = fake.start.bind(fake);
    fake.start = async (spec) => {
      seen = spec;
      return realStart(spec);
    };
    await new SessionRunner(deps(fake)).run(
      request({ policy: { ...request().policy, tools: { mode: "audit", deny: ["rm"] } } }),
    );
    expect(seen).toMatchObject({
      toolPolicy: { mode: "audit", deny: ["rm"] },
      runControl: { executionRequestId: "erq_1", sessionId: expect.any(String) },
    });
  });
});

describe("live-session recovery guard", () => {
  it("refuses to re-run a non-PREPARED session that has no result", async () => {
    store.recordRequest(request());
    const sid = store.createSession("erq_1").sessionId as string;
    const t = store.acquireLease(sid)!;
    store.transition(sid, { expectedVersion: 0, from: "PREPARED", to: "STARTING", leaseToken: t });
    store.transition(sid, { expectedVersion: 1, from: "STARTING", to: "RUNNING", leaseToken: t });
    store.releaseLease(sid, t);

    await expect(new SessionRunner(deps(countingFake())).run(request())).rejects.toThrow(/restart recovery/);
  });
});

describe("duplicate execution prevention (H-I8)", () => {
  it("a resubmission returns the same stored result and starts the adapter once", async () => {
    const runner = new SessionRunner(deps(countingFake()));
    const first = await runner.run(request());
    const second = await new SessionRunner(deps(countingFake())).run(request());
    expect(second).toEqual(first);
    expect(startCount).toBe(1);
    const rows = db.prepare("SELECT COUNT(*) c FROM runs WHERE execution_request_id = 'erq_1'").get() as { c: number };
    expect(rows.c).toBe(1);
  });
});

describe("workspace rejection", () => {
  it("fails before any adapter call when the worktree is not allowlisted", async () => {
    const authority = new WorkspaceAuthority({ repoAllowlist: [], worktreeRoot: dir });
    const runner = new SessionRunner(deps(countingFake(), { authority }));
    const result = await runner.run(
      request({
        context: { worktree: { repoPath: "/definitely/not/allowed", branch: "b", worktreePath: dir, baseRef: "r" } },
      }),
    );
    expect(result.outcome).toBe("failed");
    expect(result.failure?.kind).toBe("workspace");
    expect(startCount).toBe(0);
  });

  it("rejects a policy the adapter cannot enforce (policy_unenforceable)", async () => {
    const runner = new SessionRunner(deps(countingFake()));
    const result = await runner.run(
      request({ policy: { ...request().policy, isolation: { required: "full" } } }),
    );
    expect(result.outcome).toBe("failed");
    expect(result.failure?.kind).toBe("policy_unenforceable");
    expect(startCount).toBe(0);
  });
});

describe("successful execution + failed verification (H-I6)", () => {
  it("ends COMPLETED even though a required check failed — the plane decides", async () => {
    const authority = new WorkspaceAuthority({ repoAllowlist: [dir], worktreeRoot: dir });
    const runner = new SessionRunner(deps(countingFake(), { authority }));
    const result = await runner.run(
      request({
        context: { worktree: { repoPath: dir, branch: "b", worktreePath: dir, baseRef: "r" } },
        verification: [{ name: "unit", kind: "command", command: "exit 3", required: true }],
      }),
    );
    expect(result.outcome).toBe("completed");
    expect(result.terminalState).toBe("COMPLETED");
    expect(result.verification?.passed).toBe(false);
    expect(result.verification?.checks[0]).toMatchObject({ name: "unit", passed: false, required: true });

    const vr = events(sessionOf()).find((e) => e.type === "verification.result");
    expect(JSON.parse(vr!.payload!)).toMatchObject({ passed: false });
  });
});

describe("checks that outlast the session's lease (box, 2026-12-25: a 24 minute suite lost its result after 103 s)", () => {
  const verifying = (command: string) => {
    const authority = new WorkspaceAuthority({ repoAllowlist: [dir], worktreeRoot: dir });
    return new SessionRunner(deps(countingFake(), { authority })).run(request({
      context: { worktree: { repoPath: dir, branch: "b", worktreePath: dir, baseRef: "r" } },
      verification: [{ name: "unit", kind: "command", command, required: true }],
    }));
  };
  const lease = () => db.prepare("SELECT lease_expires_at AS at FROM runs WHERE id = ?").get(sessionOf()) as { at: string };

  it("renews the lease while they run", async () => {
    const run = verifying(`until [ -e ${join(dir, "go")} ]; do sleep 0.02; done`);
    await waitFor(() => store.forRequest("erq_1")?.state === "VERIFYING");
    db.prepare("UPDATE runs SET lease_expires_at = ? WHERE id = ?").run(new Date(Date.now() + 2_000).toISOString(), sessionOf());
    await waitFor(() => Date.parse(lease().at) > Date.now() + 30_000);
    writeFileSync(join(dir, "go"), "");
    expect((await run).verification?.passed).toBe(true);
  });

  it("stops them, and leaves the session alone, once someone else holds it", async () => {
    const run = verifying(`sleep 1; touch ${join(dir, "went-on")}`);
    run.catch(() => {});
    await waitFor(() => store.forRequest("erq_1")?.state === "VERIFYING");
    db.prepare("UPDATE runs SET lease_token = 'recovery' WHERE id = ?").run(sessionOf());
    await expect(run).rejects.toThrow(/lease lost during verification/);
    await new Promise((r) => setTimeout(r, 1_300));
    expect(existsSync(join(dir, "went-on"))).toBe(false);
    expect(store.forRequest("erq_1")?.state).toBe("VERIFYING");
  });
});

describe("one project verification suite at a time", () => {
  function fixture() {
    let finish!: () => void;
    const held = new Promise<void>(resolve => { finish = resolve; });
    const calls: string[] = [];
    let elapsed = 0;
    const verificationProviders = new VerificationProviderRegistry([{
      id: "project",
      supports: () => true,
      async run(spec, ctx) {
        calls.push(spec.name);
        if (spec.name === "one") await Promise.race([held, new Promise(resolve => ctx.signal!.addEventListener("abort", resolve))]);
        return { status: "passed", summary: String(ctx.remainingMs()) };
      },
    }]);
    const runner = new SessionRunner(deps(countingFake(), { verificationProviders, now: () => new Date(1000 + elapsed) }));
    const start = (name: string, project = true) => {
      const taskId = ("AG-" + name) as TaskId;
      db.prepare("INSERT INTO tasks (id, goal, envelope, created_at, updated_at) VALUES (?, 'g','{}','t','t')").run(taskId);
      const active = runner.start(request({
        executionRequestId: "erq_" + name, taskId, runSpec: { ...request().runSpec, taskId },
        policy: { ...request().policy, timeout: { hardMs: 60_000, verificationMs: 3_600_000 } },
        verification: [{ checkId: project ? "project:test" : "other", name, kind: "tests", required: true }],
      }));
      void active.done.catch(() => {});
      return active;
    };
    const queued = async (name: string) => {
      const active = start(name);
      await waitFor(() => store.get(active.sessionId)?.state === "VERIFYING");
      return active;
    };
    return { start, queued, calls, finish, verificationProviders, advance: (ms: number) => { elapsed += ms; } };
  }

  it("runs in order, lets other checks through, and gives the next suite its full hour", async () => {
    const q = fixture();
    const first = q.start("one");
    await waitFor(() => q.calls.length === 1);
    const second = await q.queued("two");
    const third = await q.queued("three");
    await q.start("independent", false).done;
    q.advance(2_000_000);
    q.finish();
    const results = await Promise.all([first.done, second.done, third.done]);
    expect(q.calls).toEqual(["one", "independent", "two", "three"]);
    expect(results[1]!.verification?.checks[0]?.summary).toBe("3600000");
    expect(results.every(r => r.verification?.passed)).toBe(true);
  });

  it("removes a stopped waiter and frees a stopped holder", async () => {
    const q = fixture();
    const first = q.start("one");
    await waitFor(() => q.calls.length === 1);
    const second = await q.queued("two");
    const third = await q.queued("three");
    store.requestCancel(second.sessionId);
    expect((await second.done).terminalState).toBe("CANCELLED");
    store.requestCancel(first.sessionId);
    expect((await first.done).terminalState).toBe("CANCELLED");
    expect((await third.done).verification?.passed).toBe(true);
    expect(q.calls).toEqual(["one", "three"]);
  });

  it("passes the turn on if the suite runner crashes", async () => {
    const q = fixture();
    let crash!: (error: Error) => void;
    const suite = vi.spyOn(q.verificationProviders, "run").mockImplementationOnce(() => new Promise((_, reject) => { crash = reject; }));
    const first = q.start("one");
    await waitFor(() => suite.mock.calls.length === 1);
    const second = await q.queued("two");
    crash(new Error("suite crashed"));
    await expect(first.done).rejects.toThrow("suite crashed");
    expect((await second.done).verification?.passed).toBe(true);
  });

  it("releases the turn after losing the lease without writing the old owner's result", async () => {
    const q = fixture();
    const first = q.start("one");
    await waitFor(() => q.calls.length === 1);
    const second = await q.queued("two");
    const during = q.calls.slice();
    db.prepare("UPDATE runs SET lease_token = 'recovery' WHERE id = ?").run(first.sessionId);
    await expect(first.done).rejects.toThrow(/lease lost/);
    expect((await second.done).verification?.passed).toBe(true);
    expect(during).toEqual(["one"]);
    expect(store.result(first.sessionId)).toBeFalsy();
  });

  it("blocks a two-hour waiter and removes it from the queue", async () => {
    const q = fixture();
    const first = q.start("one");
    await waitFor(() => q.calls.length === 1);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const second = q.start("two");
      await vi.advanceTimersByTimeAsync(7_200_000 + 1_000);
      expect(await second.done).toMatchObject({ terminalState: "COMPLETED", verification: { passed: false,
        checks: [{ checkId: "project:test", status: "blocked", summary: expect.stringContaining("other checks were still running") }] } });
    } finally {
      vi.useRealTimers();
      q.finish();
      await first.done;
    }
    expect((await q.start("three").done).verification?.passed).toBe(true);
    expect(q.calls).toEqual(["one", "three"]);
  });
});

describe("the checks' own time (box, 2026-12-26: a suite of about half an hour used up a run's 30 minutes, and no check had a result)", () => {
  const checking = (timeout: ExecutionRequest["policy"]["timeout"], ...commands: string[]) => {
    const authority = new WorkspaceAuthority({ repoAllowlist: [dir], worktreeRoot: dir });
    return new SessionRunner(deps(countingFake(), { authority })).run(request({
      policy: { ...request().policy, timeout },
      context: { worktree: { repoPath: dir, branch: "b", worktreePath: dir, baseRef: "r" } },
      verification: commands.map((command, i) => ({ checkId: `c${i}`, name: `c${i}`, kind: "command" as const, command, required: true })),
    }));
  };

  it("lets them run past the assistant's limit", async () => {
    const result = await checking({ hardMs: 1_000, verificationMs: 60_000 }, "sleep 1.5");
    expect(result).toMatchObject({ terminalState: "COMPLETED", verification: { passed: true } });
  });

  it("counts them against the assistant's limit without it, as before", async () => {
    expect((await checking({ hardMs: 1_000 }, "sleep 20")).terminalState).toBe("TIMED_OUT");
  });

  it("ends them at their own limit and keeps the results that were in", async () => {
    const result = await checking({ hardMs: 60_000, verificationMs: 1_500 }, "true", "exit 3", "sleep 20", "true");
    expect(result.terminalState).toBe("COMPLETED");
    expect(result.verification?.passed).toBe(false);
    expect(result.verification?.checks.map((c) => [c.checkId, c.status])).toEqual([
      ["c0", "passed"], ["c1", "failed"], ["c2", "blocked"], ["c3", "blocked"],
    ]);
  });
});

describe("secret broker at the launch boundary (§3)", () => {
  /**
   * A fake whose start() keeps a live reference to the spec object plus a
   * snapshot of `secretEnv` taken synchronously at the call.
   */
  function capturingFake(): {
    adapter: AgentAdapter;
    specRef: () => Record<string, unknown> | undefined;
    secretEnvAtStart: () => unknown;
  } {
    const fake = new FakeAdapter("a1" as AssistantId);
    let ref: Record<string, unknown> | undefined;
    let atStart: unknown;
    const realStart = fake.start.bind(fake);
    fake.start = async (spec) => {
      ref = spec as unknown as Record<string, unknown>;
      atStart = spec.secretEnv ? { ...spec.secretEnv } : undefined;
      startCount += 1;
      return realStart(spec);
    };
    return { adapter: fake, specRef: () => ref, secretEnvAtStart: () => atStart };
  }

  const CANARY = "canary-launch-only-abcdefghij";

  it("passes resolved refs to adapter.start.secretEnv, drops them after, and never persists them", async () => {
    const { adapter, specRef, secretEnvAtStart } = capturingFake();
    const runner = new SessionRunner(
      deps(adapter, { secretResolver: (ref) => (ref === "PRIMARY_REF" ? CANARY : undefined) }),
    );
    const result = await runner.run(request({ context: { secretRefs: ["PRIMARY_REF"] } }));
    expect(result.outcome).toBe("completed");

    // The resolved value reached the adapter launch env at start()...
    expect(secretEnvAtStart()).toEqual({ PRIMARY_REF: CANARY });
    // ...and the runner deleted it from the spec object once launch returned (§3).
    expect(specRef()!.secretEnv).toBeUndefined();

    // It never touched the persisted request row (canonical projection / fingerprint).
    const row = db
      .prepare("SELECT canonical_projection, request_fingerprint FROM execution_requests WHERE id = 'erq_1'")
      .get() as { canonical_projection: string; request_fingerprint: string };
    expect(row.canonical_projection).not.toContain(CANARY);
    expect(row.canonical_projection).toContain("PRIMARY_REF"); // the NAME is fine
    expect(row.request_fingerprint).not.toContain(CANARY);
  });

  it("rejects a request that names secretRefs when no resolver is configured (before adapter.start)", async () => {
    const runner = new SessionRunner(deps(countingFake())); // no secretResolver
    const result = await runner.run(request({ context: { secretRefs: ["PRIMARY_REF"] } }));
    expect(result.outcome).toBe("failed");
    expect(result.failure?.kind).toBe("policy_unenforceable");
    expect(startCount).toBe(0);
  });

  it("a verification command run through the authority does not see the secret", async () => {
    const authority = new WorkspaceAuthority({ repoAllowlist: [dir], worktreeRoot: dir });
    const runner = new SessionRunner(
      deps(countingFake(), { authority, secretResolver: () => CANARY }),
    );
    const result = await runner.run(
      request({
        context: { worktree: { repoPath: dir, branch: "b", worktreePath: dir, baseRef: "r" }, secretRefs: ["PRIMARY_REF"] },
        // exits 0 only when PRIMARY_REF is absent from the reduced env
        verification: [{ name: "no-leak", kind: "command", command: 'test -z "$PRIMARY_REF"', required: true }],
      }),
    );
    expect(result.outcome).toBe("completed");
    expect(result.verification?.passed).toBe(true);
  });
});

describe("isolation tiers (§3)", () => {
  const sandboxManifest: CapabilityManifest = {
    ...MANIFEST,
    harness: { ...MANIFEST.harness!, processIsolation: "os-sandbox" },
  };
  const withRegistry = (m: CapabilityManifest, adapter: AgentAdapter): Partial<RunnerDeps> => ({
    registry: { adapter: () => adapter, manifest: () => m },
  });

  const fullReq = () => request({ policy: { ...request().policy, isolation: { required: "full" } } });

  it("reports 'full' when the manifest declares a sandbox and the per-session probe confirms it for this launch", async () => {
    const fake = countingFake();
    let probedSpec: unknown;
    const runner = new SessionRunner(
      deps(fake, {
        ...withRegistry(sandboxManifest, fake),
        verifyIsolation: (p) => {
          probedSpec = p.runSpec;
          return true;
        },
      }),
    );
    const result = await runner.run(fullReq());
    expect(result.outcome).toBe("completed");
    expect(result.enforcement.isolation).toBe("full");
    // The probe gets the EFFECTIVE launch spec, not the bare request runSpec.
    expect(probedSpec).toMatchObject({
      prompt: "do the thing",
      runControl: { executionRequestId: "erq_1", sessionId: expect.any(String) },
    });
  });

  it("cancels the launched provider and finalizes once when the probe does not confirm", async () => {
    const fake = countingFake();
    let cancels = 0;
    const realCancel = fake.cancel.bind(fake);
    fake.cancel = async (h) => {
      cancels += 1;
      return realCancel(h);
    };
    const checkpointCalls: string[] = [];
    const runner = new SessionRunner(
      deps(fake, {
        ...withRegistry(sandboxManifest, fake),
        verifyIsolation: () => false,
        checkpoints: {
          create: async (_t, _s, reason) => {
            checkpointCalls.push(reason);
            return { id: `ckpt_${checkpointCalls.length}`, gitRef: null };
          },
        },
      }),
    );
    const result = await runner.run(fullReq());
    expect(result.failure?.kind).toBe("policy_unenforceable");
    expect(store.get(sessionOf())!.state).toBe("FAILED"); // never reached RUNNING
    expect(startCount).toBe(1); // start() DID run — probe is post-launch
    expect(cancels).toBe(1);
    expect(checkpointCalls).toEqual(["cancel"]); // exactly one checkpoint attempt
    expect(store.result(sessionOf())).toEqual(result); // finalized exactly once
  });

  it("treats a throwing probe as a failed verification (cancels + fails the session)", async () => {
    const fake = countingFake();
    const runner = new SessionRunner(
      deps(fake, {
        ...withRegistry(sandboxManifest, fake),
        verifyIsolation: () => {
          throw new Error("probe blew up");
        },
      }),
    );
    const result = await runner.run(fullReq());
    expect(result.outcome).toBe("failed");
    expect(result.failure?.kind).toBe("policy_unenforceable");
    expect(result.failure?.message).toContain("probe blew up");
  });

  it("rejects 'full' at Prepare (no adapter.start) when the manifest declares no sandbox", async () => {
    const fake = countingFake();
    const runner = new SessionRunner(
      deps(fake, { ...withRegistry(MANIFEST, fake), verifyIsolation: () => true }),
    );
    const result = await runner.run(fullReq());
    expect(result.failure?.kind).toBe("policy_unenforceable");
    expect(startCount).toBe(0);
  });

  it("a declared sandbox with NO probe configured caps the result at 'partial' and 'full' still fails", async () => {
    const fake = countingFake();
    const runner = new SessionRunner(deps(fake, withRegistry(sandboxManifest, fake)));
    const result = await runner.run(fullReq()); // no verifyIsolation dep
    expect(result.failure?.kind).toBe("policy_unenforceable");
  });

  it("reports 'partial' for a worktree-disciplined session that did not require 'full'", async () => {
    const authority = new WorkspaceAuthority({ repoAllowlist: [dir], worktreeRoot: dir });
    const runner = new SessionRunner(deps(countingFake(), { authority }));
    const result = await runner.run(
      request({
        context: { worktree: { repoPath: dir, branch: "b", worktreePath: dir, baseRef: "r" } },
        policy: { ...request().policy, isolation: { required: "partial" } },
      }),
    );
    expect(result.outcome).toBe("completed");
    expect(result.enforcement.isolation).toBe("partial");
  });

  it("accepts 'ambient' and reports it when nothing better is in force", async () => {
    const result = await new SessionRunner(deps(countingFake())).run(request());
    expect(result.outcome).toBe("completed");
    expect(result.enforcement.isolation).toBe("ambient");
  });

  it("rejects 'partial' at Prepare when only 'ambient' is achievable (no authority, no sandbox)", async () => {
    const fake = countingFake();
    const runner = new SessionRunner(deps(fake, withRegistry(MANIFEST, fake)));
    const result = await runner.run(
      request({ policy: { ...request().policy, isolation: { required: "partial" } } }),
    );
    expect(result.failure?.kind).toBe("policy_unenforceable");
    expect(startCount).toBe(0);
  });

  it("rejects 'partial' at Prepare when the authority is present but the request has no worktree", async () => {
    const authority = new WorkspaceAuthority({ repoAllowlist: [dir], worktreeRoot: dir });
    const runner = new SessionRunner(deps(countingFake(), { authority }));
    const result = await runner.run(
      request({ context: {}, policy: { ...request().policy, isolation: { required: "partial" } } }),
    );
    expect(result.failure?.kind).toBe("policy_unenforceable");
    expect(startCount).toBe(0);
  });
});

describe("verification hardening (§2)", () => {
  it("supports kind 'artifact_exists' via the workspace authority", async () => {
    const authority = new WorkspaceAuthority({ repoAllowlist: [dir], worktreeRoot: dir });
    writeFileSync(join(dir, "built.txt"), "ok");
    const runner = new SessionRunner(deps(countingFake(), { authority }));
    const result = await runner.run(
      request({
        context: { worktree: { repoPath: dir, branch: "b", worktreePath: dir, baseRef: "r" } },
        verification: [
          { checkId: "artifact-present", name: "present", kind: "artifact_exists", command: "built.txt", required: true },
          { name: "absent", kind: "artifact_exists", command: "missing.txt", required: false },
          { name: "escape", kind: "artifact_exists", command: "../etc/passwd", required: false },
        ],
      }),
    );
    expect(result.verification?.checks.find((c) => c.name === "present")).toMatchObject({
      checkId: "artifact-present",
      passed: true,
      status: "passed",
    });
    expect(result.verification?.checks.find((c) => c.name === "absent")).toMatchObject({ passed: false });
    expect(result.verification?.checks.find((c) => c.name === "escape")!.summary).toContain("rejected");
    // Only the required check counts — the two required:false failures don't flip it.
    expect(result.verification?.passed).toBe(true);
  });

  it("required:false checks report but never flip passed", async () => {
    const authority = new WorkspaceAuthority({ repoAllowlist: [dir], worktreeRoot: dir });
    const runner = new SessionRunner(deps(countingFake(), { authority }));
    const result = await runner.run(
      request({
        context: { worktree: { repoPath: dir, branch: "b", worktreePath: dir, baseRef: "r" } },
        verification: [
          { name: "advisory", kind: "command", command: "exit 1", required: false },
          { name: "gate", kind: "command", command: "exit 0", required: true },
        ],
      }),
    );
    expect(result.verification?.checks.find((c) => c.name === "advisory")).toMatchObject({ passed: false, required: false });
    expect(result.verification?.passed).toBe(true);
  });

  it("blocks provider-only verification kinds instead of executing their command as shell", async () => {
    const authority = new WorkspaceAuthority({ repoAllowlist: [dir], worktreeRoot: dir });
    const runner = new SessionRunner(deps(countingFake(), { authority }));
    const result = await runner.run(
      request({
        context: { worktree: { repoPath: dir, branch: "b", worktreePath: dir, baseRef: "r" } },
        verification: [
          {
            checkId: "browser-ui",
            name: "browser",
            kind: "browser",
            provider: "playwright",
            command: "touch should-not-exist",
            required: true,
          },
        ],
      }),
    );
    expect(result.verification?.passed).toBe(false);
    expect(result.verification?.checks[0]).toMatchObject({
      checkId: "browser-ui",
      passed: false,
      status: "blocked",
    });
    expect(result.verification?.checks[0]?.summary).toContain("no verifier provider for browser");
    expect(existsSync(join(dir, "should-not-exist"))).toBe(false);
  });

  it("honors an injected verifier registry without changing execution ownership", async () => {
    const injected: VerificationProvider = {
      id: "injected-browser",
      supports: (spec) => spec.kind === "browser",
      run: async () => ({
        status: "passed",
        summary: "injected browser verifier",
        artifacts: [{ kind: "screenshot", ref: "artifact://ui-shot", summary: "verified UI" }],
      }),
    };
    const verificationProviders = new VerificationProviderRegistry([injected]);
    const runner = new SessionRunner(deps(countingFake(), { verificationProviders }));
    const result = await runner.run(
      request({ verification: [{ name: "ui", kind: "browser", provider: "playwright", required: true }] }),
    );
    expect(result.outcome).toBe("completed");
    expect(result.verification).toMatchObject({
      passed: true,
      checks: [{ status: "passed", summary: "injected browser verifier" }],
    });
    expect(result.artifacts).toContainEqual({
      kind: "screenshot",
      ref: "artifact://ui-shot",
      summary: "verified UI",
    });
  });

  it("terminalizes with a blocked check when an injected verifier throws", async () => {
    const verificationProviders = new VerificationProviderRegistry([{
      id: "throwing-browser",
      supports: () => true,
      run: async () => { throw new Error("browser launch failed"); },
    }]);
    const runner = new SessionRunner(deps(countingFake(), { verificationProviders }));
    const result = await runner.run(
      request({ verification: [{ checkId: "ui-1", name: "ui", kind: "browser", required: true }] }),
    );
    expect(result.terminalState).toBe("COMPLETED");
    expect(result.verification).toMatchObject({
      passed: false,
      checks: [{ checkId: "ui-1", required: true, status: "blocked" }],
    });
    expect(store.get(result.sessionId)?.state).toBe("COMPLETED");
  });

  it("runs the coordinator-bound checks and persists provider evidence", async () => {
    const authority = new WorkspaceAuthority({ repoAllowlist: [dir], worktreeRoot: dir });
    const verificationProviders = new VerificationProviderRegistry([{
      id: "playwright",
      supports: (spec) => spec.kind === "browser",
      run: async () => ({
        status: "passed",
        summary: "browser flow passed",
        artifacts: [{ kind: "screenshot", ref: "artifact://screen-1", summary: "checkout page" }],
      }),
    }]);
    const verificationCoordinator = new VerificationCoordinator(
      new VerificationStore(db),
      { create: async () => ({ changedFiles: [] }) },
      authority,
    );
    const runner = new SessionRunner(deps(countingFake(), {
      authority,
      verificationProviders,
      verificationCoordinator,
    }));
    const result = await runner.run(request({
      context: { worktree: { repoPath: dir, worktreePath: dir, branch: "task/test", baseRef: "HEAD" } },
      verification: [{ checkId: "ui-1", name: "ui", kind: "browser", provider: "playwright", required: true }],
    }));
    expect(result.verification).toMatchObject({ passed: true, checks: [{ checkId: "ui-1" }] });
    expect(result.artifacts).toContainEqual(expect.objectContaining({ kind: "screenshot", ref: "artifact://screen-1" }));
    const row = db.prepare("SELECT state, artifacts FROM verification_runs WHERE session_id = ?")
      .get(result.sessionId) as { state: string; artifacts: string };
    expect(row.state).toBe("completed");
    expect(JSON.parse(row.artifacts)).toContainEqual(expect.objectContaining({ ref: "artifact://screen-1" }));
  });

  it("terminalizes with required blocked evidence when coordination fails", async () => {
    const runner = new SessionRunner(deps(countingFake(), {
      verificationCoordinator: {
        prepare: async () => { throw new Error("planner unavailable sk-secret-value"); },
        claim: () => { throw new Error("unreachable"); },
        complete: () => { throw new Error("unreachable"); },
        interrupt: () => { throw new Error("unreachable"); },
      },
    }));
    const result = await runner.run(request());
    expect(result.terminalState).toBe("COMPLETED");
    expect(result.verification).toMatchObject({
      passed: false,
      checks: [{ checkId: "preflight:coordinator", required: true, status: "blocked" }],
    });
    expect(JSON.stringify(result)).not.toContain("sk-secret-value");
  });

  it.each(["claim", "complete"] as const)("does not strand VERIFYING when coordinator %s throws", async (stage) => {
    const runner = new SessionRunner(deps(countingFake(), {
      verificationCoordinator: {
        prepare: async (sessionId, accepted) => ({
          sessionId,
          executionRequestId: accepted.executionRequestId,
          planRevisionId: "vpr_test",
          verificationRunId: "vr_test",
          checks: [],
        }),
        claim: () => { if (stage === "claim") throw new Error("claim sk-secret-value"); },
        complete: () => { throw new Error("complete sk-secret-value"); },
        interrupt: () => { throw new Error("interrupt unavailable"); },
      },
    }));
    const result = await runner.run(request());
    expect(result.terminalState).toBe("COMPLETED");
    expect(store.get(result.sessionId)?.state).toBe("COMPLETED");
    expect(result.verification).toMatchObject({
      passed: false,
      checks: [{ checkId: "preflight:lifecycle", status: "blocked", required: true }],
    });
    expect(JSON.stringify(result)).not.toContain("sk-secret-value");
  });

  it("does not let coordinator preparation outlive the session hard deadline", async () => {
    let aborted = false;
    const runner = new SessionRunner(deps(countingFake(), {
      verificationCoordinator: {
        prepare: async (_sessionId, _accepted, signal) => new Promise((_resolve) => {
          signal?.addEventListener("abort", () => { aborted = true; });
        }),
        claim: () => { throw new Error("unreachable"); },
        complete: () => { throw new Error("unreachable"); },
        interrupt: () => { throw new Error("unreachable"); },
      },
    }));
    const result = await runner.run(request({
      policy: { ...request().policy, timeout: { hardMs: 100 } },
    }));
    expect(result.terminalState).toBe("TIMED_OUT");
    expect(result.verification).toMatchObject({
      passed: false,
      checks: [{ checkId: "verification:deadline", status: "blocked" }],
    });
    expect(aborted).toBe(true);
  });

  it("honors durable cancellation while coordinator preparation is pending", async () => {
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const runner = new SessionRunner(deps(countingFake(), {
      verificationCoordinator: {
        prepare: async () => { entered(); return new Promise(() => {}); },
        claim: () => { throw new Error("unreachable"); },
        complete: () => { throw new Error("unreachable"); },
        interrupt: () => { throw new Error("unreachable"); },
      },
    }));
    const active = runner.start(request());
    await started;
    store.requestCancel(active.sessionId);
    const result = await active.done;
    expect(result.terminalState).toBe("CANCELLED");
    expect(result.verification).toMatchObject({
      passed: false,
      checks: [{ checkId: "verification:cancelled", status: "blocked" }],
    });
  });

  it("times out while the completion checkpoint is pending", async () => {
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const runner = new SessionRunner(deps(countingFake(), {
      checkpoints: {
        create: async () => { entered(); return new Promise(() => {}); },
      },
    }));
    const active = runner.start(request({
      policy: { ...request().policy, timeout: { hardMs: 100 } },
    }));
    await started;
    const result = await active.done;
    expect(result.terminalState).toBe("TIMED_OUT");
    expect(result.checkpoint).toMatchObject({ attempted: true, committed: false });
  });

  it("honors durable cancellation while the completion checkpoint is pending", async () => {
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const runner = new SessionRunner(deps(countingFake(), {
      checkpoints: {
        create: async () => { entered(); return new Promise(() => {}); },
      },
    }));
    const active = runner.start(request());
    await started;
    store.requestCancel(active.sessionId);
    const result = await active.done;
    expect(result.terminalState).toBe("CANCELLED");
    expect(result.checkpoint).toMatchObject({ attempted: true, committed: false });
  });

  it("preserves completed canonical evidence when checkpoint settlement is cancelled", async () => {
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const authority = new WorkspaceAuthority({ repoAllowlist: [dir], worktreeRoot: dir });
    const verificationStore = new VerificationStore(db);
    const verificationCoordinator = new VerificationCoordinator(
      verificationStore, { create: async () => ({ changedFiles: [] }) }, authority,
    );
    const verificationProviders = new VerificationProviderRegistry([{
      id: "proof",
      supports: () => true,
      run: async () => ({
        status: "passed",
        summary: "verified",
        artifacts: [{ kind: "review_report", ref: "artifact://proof", summary: "proof" }],
      }),
    }]);
    const runner = new SessionRunner(deps(countingFake(), {
      authority,
      verificationCoordinator,
      verificationProviders,
      checkpoints: { create: async () => { entered(); return new Promise(() => {}); } },
    }));
    const active = runner.start(request({
      verification: [{ checkId: "proof", name: "proof", kind: "review", required: true }],
    }));
    await started;
    store.requestCancel(active.sessionId);
    const result = await active.done;
    const stored = db.prepare("SELECT id FROM verification_runs WHERE session_id = ?")
      .get(active.sessionId) as { id: string };
    const canonical = verificationStore.getRun(stored.id)!;
    expect(result.terminalState).toBe("CANCELLED");
    expect(canonical.state).toBe("completed");
    expect(result.verification).toEqual(canonical.evaluation);
    expect(result.artifacts).toEqual(canonical.artifacts);
  });

  it("interrupts a durable hung verifier at the hard deadline", async () => {
    let aborted = false;
    const authority = new WorkspaceAuthority({ repoAllowlist: [dir], worktreeRoot: dir });
    const verificationProviders = new VerificationProviderRegistry([{
      id: "hung",
      supports: () => true,
      run: (_spec, context) => new Promise((_resolve) => {
        context.signal?.addEventListener("abort", () => { aborted = true; });
      }),
    }]);
    const verificationCoordinator = new VerificationCoordinator(
      new VerificationStore(db), { create: async () => ({ changedFiles: [] }) }, authority,
    );
    const runner = new SessionRunner(deps(countingFake(), {
      authority, verificationProviders, verificationCoordinator,
    }));
    const result = await runner.run(request({
      policy: { ...request().policy, timeout: { hardMs: 100 } },
      verification: [{ checkId: "hung", name: "hung", kind: "review", required: true }],
    }));
    expect(result.terminalState).toBe("TIMED_OUT");
    expect(result.verification).toMatchObject({ passed: false, checks: [{ status: "blocked" }] });
    expect(aborted).toBe(true);
    const lifecycle = db.prepare("SELECT state, interruption_reason FROM verification_runs WHERE session_id = ?")
      .get(result.sessionId) as { state: string; interruption_reason: string };
    expect(lifecycle).toMatchObject({ state: "interrupted", interruption_reason: "deadline" });
  });

  it("interrupts a durable hung verifier on cancellation", async () => {
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const authority = new WorkspaceAuthority({ repoAllowlist: [dir], worktreeRoot: dir });
    const verificationProviders = new VerificationProviderRegistry([{
      id: "hung",
      supports: () => true,
      run: async () => { entered(); return new Promise(() => {}); },
    }]);
    const verificationCoordinator = new VerificationCoordinator(
      new VerificationStore(db), { create: async () => ({ changedFiles: [] }) }, authority,
    );
    const runner = new SessionRunner(deps(countingFake(), {
      authority, verificationProviders, verificationCoordinator,
    }));
    const active = runner.start(request({
      verification: [{ checkId: "hung", name: "hung", kind: "review", required: true }],
    }));
    await started;
    store.requestCancel(active.sessionId);
    const result = await active.done;
    expect(result.terminalState).toBe("CANCELLED");
    expect(result.verification).toMatchObject({ passed: false, checks: [{ checkId: "verification:cancelled" }] });
    expect(db.prepare("SELECT state FROM verification_runs WHERE session_id = ?").get(result.sessionId))
      .toMatchObject({ state: "interrupted" });
  });

  it("executes an immutable snapshot when the caller mutates its request after start", async () => {
    const seen: string[] = [];
    const providers = new VerificationProviderRegistry([{
      id: "capture",
      supports: () => true,
      run: async (spec) => { seen.push(spec.name); return { status: "passed", summary: "ok" }; },
    }]);
    const mutable = request({
      verification: [{ checkId: "stable", name: "accepted", kind: "review", required: true }],
    });
    const active = new SessionRunner(deps(countingFake(), { verificationProviders: providers })).start(mutable);
    mutable.verification[0]!.name = "mutated";
    mutable.verification.push({ checkId: "extra", name: "extra", kind: "review", required: true });
    await active.done;
    expect(seen).toEqual(["accepted"]);
  });
});

describe("handoff envelope on YIELD (§7)", () => {
  it("assembles a ready envelope from the checkpoint snapshot in the terminal transaction", async () => {
    const tasks = new TaskStore(db);
    const checkpoints = new CheckpointService(db, tasks);
    const handoffSvc = new HandoffService(db);
    const runner = new SessionRunner(
      deps(
        countingFake({
          ok: false,
          events: [{ type: "limit.hit", summary: "5h quota exhausted", payload: { quota: [{ window: "5h", usedPercent: 100 }] } }],
        }),
        { checkpoints, handoff: handoffSvc },
      ),
    );

    const result = await runner.run(request());
    expect(result.outcome).toBe("yielded");
    expect(result.yield?.kind).toBe("limit");

    const envelopeId = (result.yield!.detail as { envelopeId: string }).envelopeId;
    const row = db
      .prepare("SELECT state, checkpoint_id, from_assistant_id FROM handoff_envelopes WHERE id = ?")
      .get(envelopeId) as { state: string; checkpoint_id: string; from_assistant_id: string };
    expect(row.state).toBe("ready");
    expect(row.from_assistant_id).toBe("a1");
    const cp = db.prepare("SELECT session_id FROM checkpoints WHERE id = ?").get(row.checkpoint_id) as {
      session_id: string;
    };
    expect(cp.session_id).toBe(sessionOf());
  });
});

describe("restart recovery", () => {
  it("a fresh runner returns the persisted result for a finished request", async () => {
    await new SessionRunner(deps(countingFake())).run(request());
    const startsBefore = startCount;
    const again = await new SessionRunner(deps(countingFake())).run(request());
    expect(again.outcome).toBe("completed");
    expect(startCount).toBe(startsBefore); // the finished session is not re-run
  });
});

describe("M16 tool gate — K18 shadow observation, K19c wiring", () => {
  const recordingGate = (mode: "shadow" | "applied", verdict: ToolGateVerdict) => {
    const calls: ToolGateInput[] = [];
    return { calls, gate: { mode, evaluate: async (input: ToolGateInput) => (calls.push(input), verdict) } };
  };

  it("shadow: evaluates tool.started post-start with the exact policy inputs, and never changes the outcome", async () => {
    const { calls, gate } = recordingGate("shadow", { outcome: "prompt", reason: "would prompt" });
    const runner = new SessionRunner(deps(countingFake(), { toolGate: gate }));
    const result = await runner.run(
      request({ policy: { budget: { enforcement: "advisory" }, timeout: { hardMs: 60_000 }, approval: { mode: "auto-approve" }, tools: { mode: "audit", allow: ["shell", "write"] }, checkpoint: { onSoftLimit: true }, isolation: { required: "ambient" } } }),
    );

    expect(result.outcome).toBe("completed"); // a shadow prompt changed nothing
    expect(calls).toEqual([
      expect.objectContaining({ hook: "post-start", toolName: "shell", commandText: "ls src", toolsAllow: ["shell", "write"], toolsDeny: undefined, approvalMode: "auto-approve", sessionId: sessionOf() }),
    ]);
  });

  it("never evaluates an event that is neither tool.started nor approval.requested", async () => {
    const { calls, gate } = recordingGate("applied", { outcome: "prompt", reason: "x" });
    const runner = new SessionRunner(deps(countingFake({ ok: true, events: defaultBody() }), { toolGate: gate }));
    await runner.run(request());
    expect(calls).toEqual([]); // defaultBody() has no tool.started and no approval
  });

  it("shadow: a would-be prompt at pre-exec leaves auto-approve answering yes with no approvals row", async () => {
    const { calls, gate } = recordingGate("shadow", { outcome: "prompt", reason: "would prompt" });
    const runner = new SessionRunner(deps(countingFake({ ok: true, events: defaultBody(), approvalAfter: 1 }), { toolGate: gate }));
    const result = await runner.run(request());
    expect(result.outcome).toBe("completed");
    expect(calls.map((c) => c.hook)).toEqual(["pre-exec"]);
    expect(calls[0]).toMatchObject({ toolName: "shell", commandText: "rm -rf ./dist" });
    const count = db.prepare("SELECT COUNT(*) c FROM approvals WHERE session_id = ?").get(sessionOf()) as { c: number };
    expect(count.c).toBe(0);
  });

  it("applied prompt at pre-exec: auto-approve is narrowed to an operator answer through ApprovalService", async () => {
    const { gate } = recordingGate("applied", { outcome: "prompt", reason: "judged: risk=high" });
    const runner = new SessionRunner(deps(countingFake({ ok: true, events: defaultBody(), approvalAfter: 1 }), { toolGate: gate }));
    const done = runner.run(request()); // auto-approve policy

    await waitFor(() => store.forRequest("erq_1")?.state === "AWAITING_APPROVAL");
    const sid = sessionOf();
    const approvals = new ApprovalService(db);
    const prq = approvals.pending(sid)[0]!.providerRequestId;
    approvals.answer(sid, prq, "approved", "user:operator");

    const result = await done;
    expect(result.outcome).toBe("completed");
    expect(approvals.get(sid, prq)!.state).toBe("delivered");
    const decision = db
      .prepare("SELECT payload FROM events WHERE run_id = ? AND type = 'guard.decision'")
      .get(sid) as { payload: string };
    expect(JSON.parse(decision.payload)).toMatchObject({ guard: "tool", directive: "pause", reason: "tool gate: judged: risk=high" });
  });

  it("applied auto-approve verdict never removes a prompt-on-escalation prompt (approvalMode is a ceiling)", async () => {
    const { gate } = recordingGate("applied", { outcome: "auto-approve", reason: "judged: risk=none" });
    const runner = new SessionRunner(deps(countingFake({ ok: true, events: defaultBody(), approvalAfter: 1 }), { toolGate: gate }));
    const done = runner.run(request(promptOnEscalation()));
    await waitFor(() => store.forRequest("erq_1")?.state === "AWAITING_APPROVAL");
    const sid = sessionOf();
    const approvals = new ApprovalService(db);
    approvals.answer(sid, approvals.pending(sid)[0]!.providerRequestId, "approved", "user");
    expect((await done).outcome).toBe("completed");
  });

  it("applied block at pre-exec cancels before the tool runs, as tool_denied", async () => {
    const { gate } = recordingGate("applied", { outcome: "block", reason: "rules deny (final, I-D1)" });
    const runner = new SessionRunner(deps(countingFake({ ok: true, events: defaultBody(), approvalAfter: 1 }), { toolGate: gate }));
    const result = await runner.run(request());
    expect(result.outcome).toBe("failed");
    expect(result.failure).toMatchObject({ kind: "tool_denied", retryable: false });
  });

  it("read-only: an applied prompt or block verdict is ignored — behaviour is exactly today's", async () => {
    for (const outcome of ["prompt", "block"] as const) {
      const { gate } = recordingGate("applied", { outcome, reason: "x" });
      const runner = new SessionRunner(deps(countingFake({ ok: true, events: defaultBody(), approvalAfter: 1 }), { toolGate: gate }));
      const result = await runner.run(request({ executionRequestId: `erq_ro_${outcome}`, policy: { ...request().policy, approval: { mode: "read-only" } } }));
      // read-only answers the approval "no"; the fake ends the run as denied.
      expect(result.failure?.kind).toBe("provider_fault");
    }
  });

  it("applied: a gate evaluation that throws fails closed to an operator prompt (I-D2)", async () => {
    const gate = { mode: "applied" as const, evaluate: async (): Promise<ToolGateVerdict> => { throw new Error("boom"); } };
    const runner = new SessionRunner(deps(countingFake({ ok: true, events: defaultBody(), approvalAfter: 1 }), { toolGate: gate }));
    const done = runner.run(request());
    await waitFor(() => store.forRequest("erq_1")?.state === "AWAITING_APPROVAL");
    const sid = sessionOf();
    const approvals = new ApprovalService(db);
    approvals.answer(sid, approvals.pending(sid)[0]!.providerRequestId, "denied", "user");
    expect((await done).outcome).toBe("failed");
  });
});

/** The DEFAULT_SCRIPT body minus its trailing message, for approval scripts. */
function defaultBody(): FakeScript["events"] {
  return [
    { type: "message", summary: "planning", payload: { text: "planning" } },
    { type: "file.changed", summary: "edit", payload: { path: "src/x.ts", kind: "update" } },
    { type: "usage.updated", summary: "usage", payload: { inputTokens: 1200, outputTokens: 450 } },
    { type: "message", summary: "done", payload: { text: "done" } },
  ];
}

// Silence "unused" for the NormalizedEvent/RunId/RunHandle imports kept for clarity.
export type _Keep = NormalizedEvent | RunId | RunHandle;

describe("execution.maxConcurrentProviderStarts", () => {
  /** Holds each run before its first event until `open(runId)`; counts starts. */
  function gatedAdapter() {
    const gates = new Map<string, () => void>();
    let n = 0;
    const adapter: AgentAdapter = {
      id: "a1" as AssistantId,
      describe: async () => MANIFEST,
      start: async () => {
        startCount += 1;
        return { runId: `g${++n}`, assistantId: "a1" as AssistantId };
      },
      resume: async () => ({ runId: "never", assistantId: "a1" as AssistantId }),
      events: async function* (handle) {
        await new Promise<void>((r) => gates.set(handle.runId as string, r));
        const ts = new Date().toISOString();
        yield { runId: handle.runId as RunId, ts, type: "run.started", summary: "started" };
        yield { runId: handle.runId as RunId, ts, type: "run.ended", summary: "done", payload: { ok: true } };
      },
      cancel: async () => {},
    };
    return { adapter, open: (runId: string) => gates.get(runId)?.(), opened: (runId: string) => gates.has(runId) };
  }
  const queueEvents = (sid: string) =>
    events(sid).filter((e) => e.type === "phase" && e.payload?.includes("provider_start_queue")).map((e) => JSON.parse(e.payload!));
  // A single task has one live owner (qcq-04a attempts): the concurrent start runs on its own task.
  const second = (): Partial<ExecutionRequest> => ({
    executionRequestId: "erq_2", taskId: "AG-2" as TaskId, runSpec: { ...request().runSpec, taskId: "AG-2" as TaskId },
  });

  it("queues a start over the cap until the running one's first event, and traces the wait", async () => {
    const g = gatedAdapter();
    const runner = new SessionRunner(deps(g.adapter, { maxConcurrentProviderStarts: 1 }));
    const a = runner.run(request());
    await waitFor(() => g.opened("g1"));
    const b = runner.run(request(second()));
    await new Promise((r) => setTimeout(r, 60));
    expect(startCount).toBe(1); // b is queued: nothing spawned for it yet
    expect(store.forRequest("erq_2")!.state).toBe("STARTING");

    g.open("g1");
    await waitFor(() => g.opened("g2"));
    expect(startCount).toBe(2);
    g.open("g2");
    await Promise.all([a, b]);

    const sidB = store.forRequest("erq_2")!.sessionId as string;
    const [waitA] = queueEvents(sessionOf());
    expect(waitA).toMatchObject({ note: "provider_start_queue", cap: 1 });
    expect(waitA.waitMs).toBeLessThan(50); // uncontended: wall clock, so not exactly 0
    const [waitB] = queueEvents(sidB);
    expect(waitB).toMatchObject({ cap: 1 });
    expect(waitB.waitMs).toBeGreaterThanOrEqual(50);
  });

  it("a session cancelled while queued ends CANCELLED without spawning", async () => {
    const g = gatedAdapter();
    const runner = new SessionRunner(deps(g.adapter, { maxConcurrentProviderStarts: 1, approvalPollMs: 5 }));
    const a = runner.run(request());
    await waitFor(() => g.opened("g1"));
    const b = runner.run(request(second()));
    await waitFor(() => store.forRequest("erq_2")?.state === "STARTING");
    store.requestCancel(store.forRequest("erq_2")!.sessionId as string);
    const resultB = await b;
    expect(resultB.terminalState).toBe("CANCELLED");
    expect(startCount).toBe(1);
    // qcq-04a: a session-only cancel while waiting for the slot; the session-terminal rule drops it.
    expect(attemptOf(store.forRequest("erq_2")!.sessionId as string)).toMatchObject({ state: "dropped", exit_proof: "never_entered", entered_at: null });

    g.open("g1");
    expect((await a).terminalState).toBe("COMPLETED");
  });

  it("a queued start whose wait is aborted (hard timeout) makes no provider call and drops its attempt (qcq-04a)", async () => {
    const g = gatedAdapter();
    const runner = new SessionRunner(deps(g.adapter, { maxConcurrentProviderStarts: 1, approvalPollMs: 5 }));
    const a = runner.run(request());
    await waitFor(() => g.opened("g1"));
    const b = runner.run(request({ ...second(), policy: { ...request().policy, timeout: { hardMs: 40 } } }));
    expect((await b).terminalState).toBe("TIMED_OUT");
    expect(startCount).toBe(1);
    expect(attemptOf(store.forRequest("erq_2")!.sessionId as string)).toMatchObject({ state: "dropped", exit_proof: "never_entered" });
    g.open("g1");
    expect((await a).terminalState).toBe("COMPLETED");
    // qcq-04b: an entered attempt with no unit is released at the end of its session's stream.
    expect(attemptOf(sessionOf())).toMatchObject({ state: "settled", exit_proof: "stream_closed_unverified", entered_at: expect.any(String) });
  });

  it("unset: no queue and no trace event (unchanged default)", async () => {
    const g = gatedAdapter();
    const runner = new SessionRunner(deps(g.adapter));
    const a = runner.run(request());
    const b = runner.run(request(second()));
    await waitFor(() => g.opened("g1") && g.opened("g2"));
    g.open("g1");
    g.open("g2");
    await Promise.all([a, b]);
    expect(queueEvents(sessionOf())).toEqual([]);
  });
});

describe("a provider that learns its session id after start (Claude's system/init)", () => {
  const LATE_REF = "FAKE-claude-session-not-real";

  /** Claude-shaped: start() returns no providerSessionRef; run.started carries it, then the run hangs. */
  function lateRefAdapter(): AgentAdapter {
    return {
      id: "a1" as AssistantId,
      describe: async () => MANIFEST,
      start: async () => ({ runId: "h3", assistantId: "a1" as AssistantId }),
      resume: async () => ({ runId: "h3", assistantId: "a1" as AssistantId }),
      events: async function* () {
        yield {
          runId: "h3" as RunId,
          ts: new Date().toISOString(),
          type: "run.started",
          summary: "started",
          payload: { providerSessionRef: LATE_REF, model: "fake-1" },
        };
        await new Promise(() => {}); // still running when the plane dies
      },
      cancel: async () => {},
    };
  }

  it("stores the ref from run.started while the session is RUNNING, so a crash now leaves something to resume", async () => {
    const runner = new SessionRunner(deps(lateRefAdapter(), { approvalPollMs: 5 }));
    const done = runner.run(request({ policy: { ...request().policy, timeout: { hardMs: 200 } } }));
    await waitFor(() => store.forRequest("erq_1")?.state === "RUNNING");
    const live = store.get(sessionOf())!;
    expect(live.providerSessionRef).toBe(LATE_REF);
    expect(live.leaseToken).toBeDefined(); // the runner still owns it: written mid-run, not at settlement
    const result = await done;
    // The runner's own CAS writes still line up after the extra version bump.
    expect(result.terminalState).toBe("TIMED_OUT");
    expect(store.get(sessionOf())!.providerSessionRef).toBe(LATE_REF);
  });

  it("FakeAdapter sessionRefAfterStart: start() hands back no ref, and the run still ends with one stored", async () => {
    const fake = new FakeAdapter("a1" as AssistantId, undefined, { sessionRefAfterStart: true });
    let atStart: RunHandle | undefined;
    const realStart = fake.start.bind(fake);
    fake.start = async (spec) => {
      const handle = await realStart(spec);
      atStart = { ...handle };
      return handle;
    };
    const result = await new SessionRunner(deps(fake)).run(request());
    expect(result.terminalState).toBe("COMPLETED");
    expect(atStart).toBeDefined();
    expect(atStart!.providerSessionRef).toBeUndefined();
    expect(store.get(sessionOf())!.providerSessionRef).toBe(`fake-session-${atStart!.runId}`);
  });

  it("keeps a ref acked at start: a later run.started naming another ref does not overwrite it", async () => {
    const fake = new FakeAdapter("a1" as AssistantId);
    const realStart = fake.start.bind(fake);
    fake.start = async (spec) => ({ ...(await realStart(spec)), providerSessionRef: "FAKE-acked-not-real" as never });
    await new SessionRunner(deps(fake)).run(request());
    expect(store.get(sessionOf())!.providerSessionRef).toBe("FAKE-acked-not-real");
  });
});

describe("the provider CLI version on the run row (K13 A2)", () => {
  const versionOf = () =>
    (db.prepare("SELECT harness_cli_version AS v FROM runs WHERE id = ?").get(sessionOf()) as { v: string | null }).v;

  /** Emits the given run.started payloads in order, then ends the run. */
  function startedAdapter(payloads: Array<Record<string, unknown> | undefined>): AgentAdapter {
    return {
      id: "a1" as AssistantId,
      describe: async () => MANIFEST,
      start: async () => ({ runId: "h4", assistantId: "a1" as AssistantId }),
      resume: async () => ({ runId: "h4", assistantId: "a1" as AssistantId }),
      events: async function* () {
        for (const payload of payloads) {
          yield { runId: "h4" as RunId, ts: new Date().toISOString(), type: "run.started", summary: "started", payload };
        }
        yield { runId: "h4" as RunId, ts: new Date().toISOString(), type: "run.ended", summary: "done", payload: { ok: true } };
      },
      cancel: async () => {},
    };
  }

  it("stores the version run.started reported, as the provider reported it", async () => {
    const result = await new SessionRunner(deps(startedAdapter([{ model: "fake-1", version: "2.1.238" }]))).run(request());
    expect(result.terminalState).toBe("COMPLETED");
    expect(versionOf()).toBe("2.1.238");
  });

  it.each([
    ["no payload", undefined],
    ["no version", { model: "fake-1" }],
    ["a blank version", { version: "  " }],
    ["a non-string version", { version: 2 }],
  ] as const)("is NULL when run.started carries %s", async (_label, payload) => {
    await new SessionRunner(deps(startedAdapter([payload]))).run(request());
    expect(versionOf()).toBeNull();
  });

  it("is write-once: a later run.started naming another version does not rewrite it", async () => {
    await new SessionRunner(deps(startedAdapter([{ version: "2.1.238" }, { version: "9.9.9" }]))).run(request());
    expect(versionOf()).toBe("2.1.238");
  });

  it("FakeAdapter [FAKE:CLI_VERSION:v] marker reports a version; without it the column stays NULL", async () => {
    const withMarker = await new SessionRunner(deps(new FakeAdapter("a1" as AssistantId))).run(
      request({ runSpec: { ...request().runSpec, prompt: "do it [FAKE:CLI_VERSION:2.1.238]" } }),
    );
    expect(withMarker.terminalState).toBe("COMPLETED");
    expect(versionOf()).toBe("2.1.238");
  });

  it("is not taken from the model or the session ref", async () => {
    await new SessionRunner(deps(startedAdapter([{ model: "claude-sonnet-5-5", providerSessionRef: "FAKE-ref-not-real" }]))).run(request());
    expect(versionOf()).toBeNull();
  });
});

describe("the provider-reported effort on the run row (P1-5)", () => {
  const effortOf = () =>
    db.prepare("SELECT effort_reported AS v, effort_reported_source AS s FROM runs WHERE id = ?").get(sessionOf()) as {
      v: string | null;
      s: string | null;
    };

  function startedAdapter(payloads: Array<Record<string, unknown> | undefined>): AgentAdapter {
    return {
      id: "a1" as AssistantId,
      describe: async () => MANIFEST,
      start: async () => ({ runId: "h5", assistantId: "a1" as AssistantId }),
      resume: async () => ({ runId: "h5", assistantId: "a1" as AssistantId }),
      events: async function* () {
        for (const payload of payloads) {
          yield { runId: "h5" as RunId, ts: new Date().toISOString(), type: "run.started", summary: "started", payload };
        }
        yield { runId: "h5" as RunId, ts: new Date().toISOString(), type: "run.ended", summary: "done", payload: { ok: true } };
      },
      cancel: async () => {},
    };
  }

  it("stores the effort run.started reported, normalized, with its source", async () => {
    const result = await new SessionRunner(deps(startedAdapter([{ model: "fake-1", effort: " High " }]))).run(request());
    expect(result.terminalState).toBe("COMPLETED");
    expect(effortOf()).toEqual({ v: "high", s: "run.started" });
  });

  it("preserves client settings on the event only, outside the run's effort cohort", async () => {
    const clientReasoningEffort = { value: "high", source: "codex-app-server.thread/start", scope: "thread" };
    const result = await new SessionRunner(deps(startedAdapter([{ clientReasoningEffort }]))).run(request());
    expect(result.terminalState).toBe("COMPLETED");
    const started = events(sessionOf()).find(e => e.type === "run.started");
    expect(JSON.parse(started!.payload!)).toEqual({ clientReasoningEffort });
    expect(effortOf()).toEqual({ v: null, s: null });
  });

  it("is write-once: a later run.started cannot rewrite the first report", async () => {
    await new SessionRunner(deps(startedAdapter([{ effort: "medium" }, { effort: "max" }]))).run(request());
    expect(effortOf()).toEqual({ v: "medium", s: "run.started" });
  });

  it.each([[{ effort: "" }], [{ effort: 3 }], [{ effort: "unknown" }], [{ effort: "high; drop table" }], [undefined]])(
    "keeps effort unknown (NULL) for a payload that is not an effort token: %j",
    async (payload) => {
      await new SessionRunner(deps(startedAdapter([payload]))).run(request());
      expect(effortOf()).toEqual({ v: null, s: null });
    },
  );

  it("is never taken from the model, the version or the requested selector", async () => {
    await new SessionRunner(deps(startedAdapter([{ model: "claude-opus-5-5-high", version: "2.1.238" }]))).run(request());
    expect(effortOf()).toEqual({ v: null, s: null });
  });

  it("FakeAdapter [FAKE:EFFORT:v] marker reports an effort; without it the column stays NULL", async () => {
    const withMarker = await new SessionRunner(deps(new FakeAdapter("a1" as AssistantId))).run(
      request({ runSpec: { ...request().runSpec, prompt: "do it [FAKE:EFFORT:xhigh]" } }),
    );
    expect(withMarker.terminalState).toBe("COMPLETED");
    expect(effortOf()).toEqual({ v: "xhigh", s: "run.started" });
  });
});

describe("the planned effort applied at launch (P1-5 follow-up, models.selection.applyEffort)", () => {
  const effortOf = () =>
    db.prepare("SELECT effort_reported AS v, effort_reported_source AS s FROM runs WHERE id = ?").get(sessionOf()) as {
      v: string | null;
      s: string | null;
    };

  function capturing(payload?: Record<string, unknown>): { adapter: AgentAdapter; specs: RunSpec[] } {
    const specs: RunSpec[] = [];
    const adapter: AgentAdapter = {
      id: "a1" as AssistantId,
      describe: async () => MANIFEST,
      start: async (spec) => { specs.push({ ...spec }); return { runId: "h6", assistantId: "a1" as AssistantId }; },
      resume: async (_ref, spec) => { specs.push({ ...spec }); return { runId: "h6", assistantId: "a1" as AssistantId }; },
      events: async function* () {
        yield { runId: "h6" as RunId, ts: new Date().toISOString(), type: "run.started", summary: "started", payload };
        yield { runId: "h6" as RunId, ts: new Date().toISOString(), type: "run.ended", summary: "done", payload: { ok: true } };
      },
      cancel: async () => {},
    };
    return { adapter, specs };
  }

  it("flag off (no plannedEffort dep): the spec carries no effort and the column stays NULL", async () => {
    const { adapter, specs } = capturing();
    await new SessionRunner(deps(adapter)).run(request());
    expect(specs[0]).not.toHaveProperty("effort");
    expect(effortOf()).toEqual({ v: null, s: null });
  });

  it("flag on: the adapter receives the planned effort and the run records it as applied", async () => {
    const { adapter, specs } = capturing();
    const seen: string[] = [];
    await new SessionRunner(deps(adapter, { plannedEffort: (r) => { seen.push(r.routingDecisionRef); return "high"; } })).run(request());
    expect(seen).toEqual(["rd_1"]);
    expect(specs[0]!.effort).toBe("high");
    expect(effortOf()).toEqual({ v: "high", s: "applied" });
  });

  it("the effort is applied at entry only: the persisted request's runSpec never carries it", async () => {
    const { adapter } = capturing();
    await new SessionRunner(deps(adapter, { plannedEffort: () => "low" })).run(request());
    const row = db.prepare("SELECT request_json, canonical_projection FROM execution_requests WHERE id = ?").get("erq_1") as
      { request_json: string | null; canonical_projection: string };
    expect(row.canonical_projection).not.toContain('"effort"');
    expect(row.request_json ?? "").not.toContain('"effort"');
  });

  it("a provider report replaces the applied value (the CLI may downgrade)", async () => {
    const { adapter } = capturing({ effort: "medium" });
    await new SessionRunner(deps(adapter, { plannedEffort: () => "max" })).run(request());
    expect(effortOf()).toEqual({ v: "medium", s: "run.started" });
  });

  it("a next-request client setting does not overwrite the effort applied by Plane", async () => {
    const { adapter } = capturing({ clientReasoningEffort: { value: "low", source: "claude-code.system/init", scope: "next-request" } });
    await new SessionRunner(deps(adapter, { plannedEffort: () => "max" })).run(request());
    expect(effortOf()).toEqual({ v: "max", s: "applied" });
  });

  it("a plan that names nothing hands no effort", async () => {
    const { adapter, specs } = capturing();
    await new SessionRunner(deps(adapter, { plannedEffort: () => undefined })).run(request());
    expect(specs[0]).not.toHaveProperty("effort");
    expect(effortOf()).toEqual({ v: null, s: null });
  });

  it("an adapter that refuses the effort records nothing as applied", async () => {
    const adapter: AgentAdapter = {
      ...capturing().adapter,
      start: async () => { throw new Error("effort \"turbo\" is not a Claude Code effort"); },
    };
    const result = await new SessionRunner(deps(adapter, { plannedEffort: () => "turbo" })).run(request());
    expect(result.terminalState).not.toBe("COMPLETED");
    expect(effortOf()).toEqual({ v: null, s: null });
  });
});

describe("qcq-04a provider-entry commit on the Harness boundary (packet 2.4.1)", () => {
  it("binds a held direct attempt at session insert, enters it once, and settles it at the session's end", async () => {
    const runner = new SessionRunner(deps(countingFake()));
    const result = await runner.run(request());
    expect(result.terminalState).toBe("COMPLETED");
    expect(startCount).toBe(1);
    // `live` at the handle is pinned in session-store.test.ts; qcq-04b settles it when the session ends (no unit).
    expect(attemptOf(sessionOf())).toMatchObject({ kind: "direct", candidate_slot: 0, state: "settled", exit_proof: "stream_closed_unverified", entered_at: expect.any(String) });
    const types = (db.prepare("SELECT type FROM scheduler_events WHERE task_id = 'AG-1' ORDER BY id").all() as { type: string }[]).map((e) => e.type);
    expect(types.filter((t) => t === "attempt.entered")).toHaveLength(1);
  });

  it("a secret resolution that throws after the precheck makes zero provider calls and drops the attempt", async () => {
    const runner = new SessionRunner(deps(countingFake(), { secretResolver: () => { throw new Error("FAKE-vault-unavailable-not-real"); } }));
    const result = await runner.run(request({ context: { secretRefs: ["PRIMARY_REF"] } }));
    expect(result.terminalState).toBe("FAILED");
    expect(startCount).toBe(0);
    expect(attemptOf(sessionOf())).toMatchObject({ state: "dropped", exit_proof: "never_entered", entered_at: null });
  });

  it("a lease taken over during preparation reaches the commit as not_owner; recovery's terminalize drops the attempt", async () => {
    let taken: string | undefined;
    const runner = new SessionRunner(deps(countingFake(), {
      // Hold the runner inside secret resolution while recovery takes the expired lease.
      secretResolver: () => {
        const sid = sessionOf();
        db.prepare("UPDATE runs SET lease_expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(sid);
        taken = store.acquireLease(sid)!;
        return "FAKE-secret-not-real";
      },
    }));
    await expect(runner.run(request({ context: { secretRefs: ["PRIMARY_REF"] } }))).rejects.toThrow(/lease|fenced/i);
    expect(startCount).toBe(0);
    const sid = sessionOf();
    expect(attemptOf(sid)).toMatchObject({ state: "held", entered_at: null });
    // Recovery settles the session it now owns; the session-terminal rule drops the held attempt.
    const session = store.get(sid)!;
    store.terminalize(sid, {
      expectedVersion: session.version, from: session.state as never, to: "FAILED", leaseToken: taken!, settlementOwner: "recovery",
      result: {
        schemaVersion: 1, sessionId: sid as never, terminalState: "FAILED", outcome: "failed", artifacts: [],
        usage: { accounting: "none" }, checkpoint: { attempted: false, committed: false },
        enforcement: { tools: "audit", budget: "advisory", isolation: "ambient" },
        failure: { kind: "internal", retryable: false, message: "orphaned at recovery" },
      } as never,
    });
    expect(attemptOf(sid)).toMatchObject({ state: "dropped", exit_proof: "never_entered" });
  });

  it("a duplicate caller at the store gets not_owner and leaves the entered attempt untouched", async () => {
    store.recordRequest(request());
    const sid = store.createSession("erq_1").sessionId as string;
    const lease = store.acquireLease(sid)!;
    expect(store.enterProvider(sid, lease)).toMatchObject({ ok: true });
    const before = attemptOf(sid);
    expect(store.enterProvider(sid, lease)).toMatchObject({ ok: false, kind: "not_owner" });
    expect(attemptOf(sid)).toEqual(before);
  });
});
