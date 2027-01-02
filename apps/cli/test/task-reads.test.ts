/**
 * p1-3 slice 1: `aos task ls|show|events [--follow]|verdict` against a real plane (routes, router,
 * database, FakeAdapter). Each command reaches only its COMMAND_ROUTES; --json is the served body
 * (or the served reads under named keys); `--follow` streams a task from approval to done.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { buildContextObservation } from "@agent-plane/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TaskEvent } from "../../web/src/api.js";
import { COMMAND_ROUTES, evidenceText, verdictText, type TaskVerdict } from "../src/task.js";
import { aos, bearer, bootPlane, TWO_FAKES, type Plane } from "./helpers.js";
import { WAIT_LIMIT_MS } from "../../../vitest.shared.js";

let plane: Plane | undefined;
afterEach(async () => { await plane?.close(); plane = undefined; });

const task = (argv: string[], opts: { fetchImpl?: typeof fetch } = {}) => aos(plane!, argv, { ...opts, group: "task" });
const auth = () => ({ authorization: `Bearer ${bearer(plane!)}` });

async function start(id: string, assistantId = "fake-a") {
  const res = await plane!.built.app.inject({ method: "POST", url: `/api/tasks/${id}/start`, headers: auth(), payload: { assistantId } });
  expect(res.statusCode, res.body).toBe(200);
}

/** A fetch that records `METHOD path` with task and run ids replaced by `:id`. */
function recorder(ids: string[]) {
  const seen = new Set<string>();
  const fetchImpl: typeof fetch = (input, init) => {
    let path = new URL(String(input)).pathname;
    for (const id of ids) path = path.replace(`/${id}`, "/:id");
    seen.add(`${init?.method ?? "GET"} ${path}`);
    return fetch(input, init);
  };
  return { seen, fetchImpl };
}

function awaitEvent(id: string, type: string): Promise<void> {
  return new Promise((resolve) => {
    const off = plane!.built.bus.subscribe(id, (p) => { if (p.event?.type === type) { off(); resolve(); } });
  });
}

it.each([{ harness: false, action: "approve" }, { harness: true, action: "deny" }])(
  "$action answers a listed request through the real aos binary (Harness: $harness)", async ({ harness, action }) => {
    const running = plane = await bootPlane(`${TWO_FAKES}execution:\n  harnessModes:\n    single: ${harness}\npolicy:\n  approvalMode: prompt-on-escalation\n`);
    const taskId = running.built.tasks.create({ goal: "Review the change [FAKE:APPROVAL]" }).taskId;
    const bin = fileURLToPath(new URL("../bin/aos.mjs", import.meta.url));
    const run = promisify(execFile);
    const cli = (...args: string[]) => run(process.execPath, [bin, "task", ...args], {
      env: { ...process.env, AGENT_PLANE_HOME: running.home, AGENT_PLANE_WORKSPACE: "personal", AOS_API_URL: running.origin, AOS_CREDENTIAL_FILE: undefined },
    });
    expect(JSON.parse((await cli("approvals", taskId, "--json")).stdout)).toEqual({ taskId, approvals: [] });
    const requested = awaitEvent(taskId, "approval.requested");
    await start(taskId);
    await requested;
    const rows = (await running.built.app.inject({
      method: "GET", url: `/api/tasks/${taskId}/events`, headers: auth(),
    })).json() as TaskEvent[];
    const ask = rows.find(row => row.type === "approval.requested")!;
    const requestId = (ask.payload as { requestId: string }).requestId;
    expect(JSON.parse((await cli("approvals", taskId, "--json")).stdout)).toEqual({
      taskId, approvals: [{ requestId, summary: ask.summary, input: "rm -rf ./dist" }],
    });
    expect((await cli("approvals", taskId)).stdout).toContain(`${requestId} · ${ask.summary}\nTool input:\nrm -rf ./dist`);
    await expect(cli(action, taskId)).rejects.toMatchObject({
      code: 2, stdout: "", stderr: expect.stringContaining("requires an explicit --request"),
    });
    const answered = await cli(action, taskId, "--request", requestId, "--json");
    expect(JSON.parse(answered.stdout)).toEqual({ ok: true });
    expect(await running.built.orchestrator.waitForSettled(taskId)).toBe(action === "approve" ? "COMPLETED" : "FAILED");
    await expect(cli(action === "approve" ? "deny" : "approve", taskId, "--request", requestId)).rejects.toMatchObject({
      code: 1, stdout: "", stderr: expect.stringMatching(/HTTP 409.*Check aos task approvals/),
    });
    expect((await cli("approvals", taskId)).stdout).toContain("No pending approvals.");
    await expect(cli("approvals", "missing", "--json")).rejects.toMatchObject({
      code: 1, stdout: "", stderr: expect.stringContaining("no task missing"),
    });
  });

it("shows an exact file path and truncates tool input only past 500 characters", async () => {
  plane = await bootPlane();
  const { taskId } = plane.built.tasks.create({ goal: "Read the fixture [FAKE:APPROVAL]" });
  const requested = awaitEvent(taskId, "approval.requested");
  await start(taskId);
  await requested;
  const path = "folder with spaces/" + "é".repeat(500 - "folder with spaces/".length);
  for (const suffix of ["", "x"]) {
    const listed = await task(["approvals", taskId], {
      async fetchImpl(input, init) {
        const response = await fetch(input, init);
        if (!new URL(String(input)).pathname.endsWith("/events")) return response;
        const events = await response.json() as TaskEvent[];
        return Response.json(events.map(event => event.type !== "approval.requested" ? event : {
          ...event, summary: "Allow Read?", payload: { ...event.payload, input: { file_path: path + suffix } },
        }));
      },
    });
    expect(listed.code, listed.err).toBe(0);
    expect(listed.out.split("\n").slice(1)).toEqual([
      "Tool input:", path, ...(suffix ? ["[Tool input truncated after 500 characters]"] : []),
    ]);
  }
});

it("reports a lost approval response without submitting the decision again", async () => {
  plane = await bootPlane();
  const { taskId } = plane.built.tasks.create({ goal: "Review fake approval [FAKE:APPROVAL]" });
  const requested = awaitEvent(taskId, "approval.requested");
  await start(taskId);
  await requested;
  const pending = await task(["approvals", taskId, "--json"]);
  const { requestId } = JSON.parse(pending.out).approvals[0];
  const submissions: string[] = [];
  const lost = await task(["approve", taskId, "--request", requestId, "--json"], {
    async fetchImpl(input, init) {
      submissions.push(`${init?.method} ${new URL(String(input)).pathname}`);
      const answer = await fetch(input, init);
      expect(answer.status).toBe(200);
      await answer.text();
      throw new Error("Simulated response loss");
    },
  });
  expect(lost).toMatchObject({ code: 1, out: "", err: expect.stringContaining("Approval decision outcome is ambiguous") });
  expect(submissions).toEqual([`POST /api/tasks/${taskId}/input`]);
  expect(await plane.built.orchestrator.waitForSettled(taskId)).toBe("COMPLETED");
});

it("checkpoints a live task and follows its handoff to the receiving run verdict", async () => {
  const running = plane = await bootPlane(`${TWO_FAKES}execution:\n  harnessModes:\n    single: true\npolicy:\n  approvalMode: prompt-on-escalation\n`);
  const bin = fileURLToPath(new URL("../bin/aos.mjs", import.meta.url));
  const cli = (...args: string[]) => promisify(execFile)(process.execPath, [bin, "task", ...args], {
    env: { ...process.env, AGENT_PLANE_HOME: running.home, AGENT_PLANE_WORKSPACE: "personal", AOS_API_URL: running.origin, AOS_CREDENTIAL_FILE: undefined },
  });
  // Keep real processes for checkpoint, both handoff outcomes, and concurrent
  // follow/approve. Setup and reads use the same runTask and real HTTP server
  // without eight additional cold Node + tsx starts on a single CPU.
  const inProcess = async (...args: string[]) => {
    const result = await task(args);
    expect(result.code, result.err).toBe(0);
    return { stdout: result.out };
  };
  const { taskId } = JSON.parse((await inProcess("new", "Review the change [FAKE:APPROVAL]", "--json")).stdout);
  expect(JSON.parse((await inProcess("handoffs", taskId, "--json")).stdout)).toEqual([]);
  const requested = awaitEvent(taskId, "approval.requested");
  await inProcess("start", taskId, "--assistant", "fake-a");
  await requested;
  const manual = JSON.parse((await cli("checkpoint", taskId, "--json")).stdout);
  expect(manual.id).toEqual(expect.any(String));
  await expect(cli("handoff", taskId, "--to", "fake-a")).rejects.toMatchObject({
    code: 1, stdout: "", stderr: expect.stringContaining("HTTP 409"),
  });
  const receiverRequested = awaitEvent(taskId, "approval.requested");
  const receipt = JSON.parse((await cli("handoff", taskId, "--to", "fake-b", "--json")).stdout);
  expect(receipt).toEqual({ assistantId: "fake-b", runId: expect.any(String) });
  const rows = JSON.parse((await inProcess("handoffs", taskId, "--json")).stdout);
  expect(rows).toEqual([expect.objectContaining({
    from_assistant: "fake-a", to_assistant: "fake-b", trigger: "manual", checkpoint_id: expect.any(String),
  })]);
  expect((await inProcess("handoffs", taskId)).stdout).toContain("fake-a → fake-b");
  expect(rows[0].checkpoint_id).not.toBe(manual.id);
  const checkpoints = JSON.parse((await inProcess("checkpoint", taskId, "--list", "--json")).stdout);
  expect(checkpoints).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: manual.id, reason: "manual" }),
    expect.objectContaining({ id: rows[0].checkpoint_id, reason: "handoff" }),
  ]));

  await receiverRequested;
  const approvals = JSON.parse((await inProcess("approvals", taskId, "--json")).stdout);
  expect(approvals.approvals).toHaveLength(1);
  const following = cli("events", taskId, "--follow", "--json");
  await Promise.race([
    once(following.child.stdout!, "data"),
    following.then(() => { throw new Error("Event follower exited before the receiving run was approved"); }),
  ]);
  await cli("approve", taskId, "--request", approvals.approvals[0].requestId);
  const frames = (await following).stdout.trim().split("\n").map((line) => JSON.parse(line));
  expect(frames.at(-1)).toMatchObject({ kind: "state", state: { state: "COMPLETED" } });
  expect(JSON.parse((await inProcess("verdict", taskId, "--json")).stdout)).toMatchObject({
    taskId, state: "COMPLETED",
    run: { id: receipt.runId, assistantId: "fake-b", state: "COMPLETED" },
    verdict: { label: "passed" },
  });
});

it.each([
  [{ deferred: "resource", resource: "pool-a", units: 1 }, "Handoff waiting for capacity on pool-a (1 units)."],
  [{ deferred: "continuation", reason: "account grant pending" }, "Handoff waiting for dispatch: account grant pending"],
] as const)("reports a deferred handoff without claiming a successor started (%j)", async (receipt, expected) => {
  plane = await bootPlane();
  const fetchImpl: typeof fetch = async (input, init) => {
    expect(new URL(String(input)).pathname).toBe("/api/tasks/task-1/handoff");
    expect(init?.method).toBe("POST");
    return Response.json(receipt);
  };
  expect(await task(["handoff", "task-1"], { fetchImpl })).toMatchObject({ code: 0, out: expected });
  const result = await task(["handoff", "task-1", "--json"], { fetchImpl });
  expect(result.code).toBe(0);
  expect(JSON.parse(result.out)).toEqual(receipt);
});

it("wakes a waiting task through the real aos binary and reports the observed dispatch", async () => {
  const running = plane = await bootPlane();
  const { taskId } = running.built.tasks.create({ goal: "Run a waiting fake task" });
  const notBefore = new Date(Date.now() + 3_600_000).toISOString();
  const bin = fileURLToPath(new URL("../bin/aos.mjs", import.meta.url));
  const run = promisify(execFile);
  const cli = (...args: string[]) => run(process.execPath, [bin, "task", ...args], {
    env: { ...process.env, AGENT_PLANE_HOME: running.home, AGENT_PLANE_WORKSPACE: "personal", AOS_API_URL: running.origin, AOS_CREDENTIAL_FILE: undefined },
  });
  await expect(cli("run-now", taskId)).rejects.toMatchObject({
    code: 1, stderr: expect.stringContaining("did not report a wait generation"),
  });
  const wait = running.built.scheduler.attach(taskId, { kind: "time", notBefore });
  const result = JSON.parse((await cli("run-now", taskId, "--json")).stdout);
  expect(result).toMatchObject({
    outcome: "dispatched", dispatch: { origin: "run-now", phase: "started", condition_generation: wait.generation },
  });
  expect(result.dispatch.dispatch_id).toBe(result.dispatchId);
  expect(await running.built.orchestrator.waitForSettled(taskId)).toBe("COMPLETED");

  for (const assistant of ["fake-a", "fake-b"]) expect((await aos(running, ["disable", assistant])).code).toBe(0);
  const blockedId = running.built.tasks.create({ goal: "Wait when no assistant is eligible" }).taskId;
  running.built.scheduler.attach(blockedId, { kind: "time", notBefore });
  const blocked = (await cli("run-now", blockedId)).stdout;
  expect(blocked).toContain("reparked");
  expect(blocked).toContain("Reason: no_candidate");
  expect(blocked).toContain("Task state: WAITING_");
  expect(running.db.prepare("SELECT COUNT(*) AS count FROM runs WHERE task_id = ?").get(blockedId)).toEqual({ count: 0 });
});

it("sends the observed generation once and reports a conflict when it changed", async () => {
  const running = plane = await bootPlane();
  const { taskId } = running.built.tasks.create({ goal: "Do not wake a replaced wait" });
  const notBefore = new Date(Date.now() + 3_600_000).toISOString();
  const first = running.built.scheduler.attach(taskId, { kind: "time", notBefore });
  const calls: string[] = [];
  const result = await task(["run-now", taskId, "--json"], {
    async fetchImpl(input, init) {
      calls.push(`${init?.method} ${new URL(String(input)).pathname}`);
      if (init?.method === "POST") {
        expect(JSON.parse(init.body as string)).toEqual({ generation: first.generation });
        expect(init.redirect).toBe("error");
        running.built.scheduler.attach(taskId, { kind: "time", notBefore, reason: "Replaced concurrently" });
      }
      return fetch(input, init);
    },
  });
  expect(result).toMatchObject({
    code: 1, out: "", err: expect.stringMatching(/HTTP 409.*Condition generation or task ownership changed.*task wait/),
  });
  expect(calls).toEqual([`GET /api/tasks/${taskId}/wait`, `POST /api/tasks/${taskId}/run-now`]);
  expect(running.built.scheduler.dispatches(taskId)).toEqual([]);
  expect(running.built.scheduler.condition(taskId)).toMatchObject({ generation: first.generation + 1, state: "active" });
});

it("stops a running task through the real aos binary and checks its task state separately", async () => {
  const running = plane = await bootPlane(`${TWO_FAKES}execution:\n  harnessModes:\n    single: true\npolicy:\n  approvalMode: prompt-on-escalation\n`);
  const { taskId } = running.built.tasks.create({ goal: "Review a change [FAKE:APPROVAL]" });
  const requested = awaitEvent(taskId, "approval.requested");
  await start(taskId);
  await requested;
  const bin = fileURLToPath(new URL("../bin/aos.mjs", import.meta.url));
  const run = promisify(execFile);
  const cli = (...args: string[]) => run(process.execPath, [bin, "task", ...args], {
    env: { ...process.env, AGENT_PLANE_HOME: running.home, AGENT_PLANE_WORKSPACE: "personal", AOS_API_URL: running.origin, AOS_CREDENTIAL_FILE: undefined },
  });
  const before = JSON.parse((await cli("approvals", taskId, "--json")).stdout);
  expect(before.approvals).toHaveLength(1);
  const stop = await cli("stop", taskId);
  expect(stop.stdout).toContain(`Stop request accepted for ${taskId}`);
  expect(JSON.parse((await cli("show", taskId, "--json")).stdout)).toMatchObject({ state: "CANCELLED" });
  await expect(cli("stop", "missing", "--json")).rejects.toMatchObject({
    code: 1, stdout: "", stderr: expect.stringMatching(/HTTP 409.*Check aos task show/),
  });
});

it("reports a lost stop response after exactly one cancellation request", async () => {
  plane = await bootPlane();
  const { taskId } = plane.built.tasks.create({ goal: "Stop an unstarted task" });
  const calls: string[] = [];
  const lost = await task(["stop", taskId, "--json"], {
    async fetchImpl(input, init) {
      calls.push(`${init?.method} ${new URL(String(input)).pathname}`);
      expect(init?.redirect).toBe("error");
      const response = await fetch(input, init);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true });
      throw new Error("Simulated response loss");
    },
  });
  expect(lost).toMatchObject({ code: 1, out: "", err: expect.stringContaining("Stop outcome is ambiguous") });
  expect(calls).toEqual([`POST /api/tasks/${taskId}/cancel`]);
  const shown = await task(["show", taskId, "--json"]);
  expect(shown.code, shown.err).toBe(0);
  expect(JSON.parse(shown.out)).toMatchObject({ state: "CANCELLED", runs: [] });
});

it("creates an unstarted task from a goal with the real aos binary", async () => {
  const running = plane = await bootPlane();
  const bin = fileURLToPath(new URL("../bin/aos.mjs", import.meta.url));
  const run = promisify(execFile);
  const create = (...args: string[]) => run(process.execPath, [bin, "task", "new", ...args], {
    env: { ...process.env, AGENT_PLANE_HOME: running.home, AGENT_PLANE_WORKSPACE: "personal", AOS_API_URL: running.origin, AOS_CREDENTIAL_FILE: undefined },
  });
  const goal = "Document the parser entry points";
  const key = "task-new-test-key-1";
  await expect(create("  ")).rejects.toMatchObject({ code: 2, stdout: "" });
  const { taskId } = JSON.parse((await create(goal, "--idempotency-key", key, "--json")).stdout);
  expect(taskId).toMatch(/^AG-/);
  expect((await create(goal, "--idempotency-key", key)).stdout.trim()).toBe(taskId);
  await expect(create("Different goal", "--idempotency-key", key)).rejects.toMatchObject({
    code: 1, stdout: "", stderr: expect.stringContaining("used with different input"),
  });
  const detail = await running.built.app.inject({
    method: "GET", url: `/api/tasks/${taskId}`, headers: auth(),
  });
  expect(detail.statusCode, detail.body).toBe(200);
  expect(detail.json()).toMatchObject({ goal, state: "CREATED", runs: [] });
  expect(detail.json()).not.toHaveProperty("sourceIdea");
  expect(running.built.tasks.list()).toHaveLength(1);

  const lost = await task(["new", "Recover an uncertain create"], {
    async fetchImpl(input, init) {
      const response = await fetch(input, init);
      expect(response.status).toBe(201);
      throw new Error("Simulated response loss");
    },
  });
  expect(lost).toMatchObject({ code: 1, out: "", err: expect.stringContaining("Task creation could not be confirmed") });
  const retryKey = lost.err.match(/--idempotency-key ([A-Za-z0-9._:-]+)/)?.[1];
  expect(retryKey).toBeDefined();
  const recovered = JSON.parse((await create("Recover an uncertain create", "--idempotency-key", retryKey!, "--json")).stdout);
  expect(running.built.tasks.get(recovered.taskId)?.state).toBe("CREATED");
  expect(running.built.tasks.list()).toHaveLength(2);
  expect(running.db.prepare("SELECT COUNT(*) AS count FROM runs").get()).toEqual({ count: 0 });
});

it("reports the plane's wait and resource status with the real aos binary", async () => {
  const running = plane = await bootPlane(TWO_FAKES + "scheduler:\n  enabled: false\n  resources:\n    gpu: 1\n");
  const { taskId } = running.built.tasks.create({ goal: "Inspect a resource wait" });
  const bin = fileURLToPath(new URL("../bin/aos.mjs", import.meta.url));
  const run = promisify(execFile);
  const wait = (id: string, ...args: string[]) => run(process.execPath, [bin, "task", "wait", id, ...args], {
    env: { ...process.env, AGENT_PLANE_HOME: running.home, AGENT_PLANE_WORKSPACE: "personal", AOS_API_URL: running.origin, AOS_CREDENTIAL_FILE: undefined },
  });
  const served = async () => {
    const res = await running.built.app.inject({
      method: "GET", url: `/api/tasks/${taskId}/wait`, headers: auth(),
    });
    expect(res.statusCode, res.body).toBe(200);
    return res.json();
  };

  expect(JSON.parse((await wait(taskId, "--json")).stdout)).toMatchObject({
    condition: null, openDispatch: null, resourceWait: null, schedulerEnabled: false,
  });
  expect((await wait(taskId)).stdout).toContain("No wait condition.");

  const notBefore = new Date(Date.now() + 3_600_000).toISOString();
  running.built.scheduler.attach(taskId, {
    kind: "resource", resource: "gpu", notBefore, reason: "Wait for the test pool",
  });
  const snapshot = await served();
  expect(snapshot).toMatchObject({
    condition: { kind: "resource", state: "active" },
    resourceWait: { resource: "gpu", blockedBy: "condition", queuePosition: 0 },
  });
  expect(JSON.parse((await wait(taskId, "--json")).stdout)).toEqual(snapshot);
  const human = (await wait(taskId)).stdout;
  expect(human).toContain("Wait: resource · active");
  expect(human).toContain("Reason: Wait for the test pool");
  expect(human).toContain(`Not before: ${notBefore}`);
  expect(human).toContain("Resource: gpu · condition · 1 available, 1 needed");
  expect(human).not.toContain("Queue position:");
  expect(await served()).toEqual(snapshot);
  expect(running.db.prepare("SELECT COUNT(*) AS count FROM runs").get()).toEqual({ count: 0 });
  await expect(wait("missing", "--json")).rejects.toMatchObject({
    code: 1, stdout: "", stderr: expect.stringContaining("no task missing"),
  });
});

it("reports recorded and unavailable context with the real aos binary", async () => {
  const running = plane = await bootPlane();
  const { taskId } = running.built.tasks.create({ goal: "Inspect context" });
  const bin = fileURLToPath(new URL("../bin/aos.mjs", import.meta.url));
  const run = promisify(execFile);
  const context = (id: string, ...args: string[]) => run(process.execPath, [bin, "task", "context", id, ...args], {
    env: { ...process.env, AGENT_PLANE_HOME: running.home, AGENT_PLANE_WORKSPACE: "personal", AOS_API_URL: running.origin, AOS_CREDENTIAL_FILE: undefined },
  });
  const served = async () => {
    const response = await running.built.app.inject({
      method: "GET", url: `/api/tasks/${taskId}/context`, headers: auth(),
    });
    expect(response.statusCode, response.body).toBe(200);
    return response.json();
  };

  const unavailable = await served();
  expect(unavailable).toMatchObject({ status: "unavailable", reason: "no execution session for this task" });
  expect(JSON.parse((await context(taskId, "--json")).stdout)).toEqual(unavailable);
  expect((await context(taskId)).stdout).toContain("Context: unavailable");

  const now = new Date().toISOString();
  const sessionId = "es_context_fixture";
  running.db.prepare(`
    INSERT INTO runs (id, task_id, assistant_id, state, session_state, execution_request_id, started_at)
    VALUES (?, ?, 'fake-a', 'ACTIVE', 'RUNNING', 'erq_context_fixture', ?)
  `).run(sessionId, taskId, now);
  const observation = buildContextObservation(
    { occupancyTokens: 20_000, occupancySource: "provider-reported", effectiveWindowTokens: 100_000 },
    { sessionId, sequence: 1, now },
  );
  running.db.prepare(`
    INSERT INTO events (run_id, seq, ts, type, summary, payload)
    VALUES (?, 1, ?, 'context.observed', 'Context fixture', ?)
  `).run(sessionId, now, JSON.stringify(observation));

  const known = await served();
  expect(known).toMatchObject({ status: "known", observation: { freshness: "live", pressure: 0.2 } });
  expect(JSON.parse((await context(taskId, "--json")).stdout)).toEqual(known);
  const text = (await context(taskId)).stdout;
  expect(text).toContain("Occupancy: 20000 tokens (provider-reported)");
  expect(text).toContain("Effective window: 100000 tokens (provider-reported)");
  expect(text).toContain("Pressure: 20.0%");

  running.db.prepare("UPDATE events SET ts = ? WHERE run_id = ?")
    .run(new Date(0).toISOString(), sessionId);
  const stale = (await context(taskId)).stdout;
  expect(stale).toContain("Observation: stale");
  expect(stale).not.toContain("Pressure:");
  await expect(context("missing", "--json")).rejects.toMatchObject({
    code: 1, stdout: "", stderr: expect.stringContaining("no task missing"),
  });
});

it("creates and lists checkpoints and reads handoff notes with the real aos binary", async () => {
  const running = plane = await bootPlane();
  const goal = "Document the parser entry points";
  const { taskId } = running.built.tasks.create({ goal });
  const bin = fileURLToPath(new URL("../bin/aos.mjs", import.meta.url));
  const run = promisify(execFile);
  const cli = (command: string, id: string, ...args: string[]) => run(process.execPath, [bin, "task", command, id, ...args], {
    env: { ...process.env, AGENT_PLANE_HOME: running.home, AGENT_PLANE_WORKSPACE: "personal", AOS_API_URL: running.origin, AOS_CREDENTIAL_FILE: undefined },
  });
  const served = async (name: string) => {
    const response = await running.built.app.inject({
      method: "GET", url: `/api/tasks/${taskId}/files/${name}.md`, headers: auth(),
    });
    expect(response.statusCode, response.body).toBe(200);
    return response.body;
  };

  const progress = await served("progress");
  expect(progress).toContain(goal);
  expect(JSON.parse((await cli("notes", taskId, "--json")).stdout)).toEqual({ progress, handoff: null });
  expect((await cli("notes", taskId)).stdout).toContain("handoff.md\nNo checkpoint yet.");
  expect(JSON.parse((await cli("checkpoint", taskId, "--list", "--json")).stdout)).toEqual([]);
  expect((await cli("checkpoint", taskId, "--list")).stdout).toContain("No checkpoints yet.");
  const receipt = JSON.parse((await cli("checkpoint", taskId, "--json")).stdout);
  expect(receipt).toMatchObject({ id: expect.any(String), at: expect.any(String) });
  expect(JSON.parse((await cli("checkpoint", taskId, "--list", "--json")).stdout)).toEqual([
    expect.objectContaining({ id: receipt.id, at: receipt.at, reason: "manual" }),
  ]);
  expect((await cli("checkpoint", taskId, "--list")).stdout).toContain(receipt.id);
  await expect(cli("checkpoint", "missing", "--list")).rejects.toMatchObject({
    code: 1, stdout: "", stderr: expect.stringContaining("no task missing"),
  });
  const handoff = await served("handoff");
  expect(handoff).toContain(goal);
  expect(JSON.parse((await cli("notes", taskId, "--json")).stdout)).toEqual({ progress, handoff });
  const text = (await cli("notes", taskId)).stdout;
  expect(text).toContain(`progress.md\n${progress.trimEnd()}`);
  expect(text).toContain(`handoff.md\n${handoff.trimEnd()}`);
  await expect(cli("notes", "missing", "--json")).rejects.toMatchObject({
    code: 1, stdout: "", stderr: expect.stringContaining("no task missing"),
  });
});

it("previews routing through the plane, records the decision, and leaves the task unstarted", async () => {
  plane = await bootPlane();
  const id = plane.built.tasks.create({ goal: "Document the parser module" }).taskId;
  const detail = async () => (await plane!.built.app.inject({
    method: "GET", url: `/api/tasks/${id}`, headers: auth(),
  })).json();
  const before = await detail();
  const calls: string[] = [];
  let served: unknown;
  const fetchImpl: typeof fetch = async (input, init) => {
    calls.push(`${init?.method} ${new URL(String(input)).pathname}`);
    expect(JSON.parse(init?.body as string)).toEqual({ assistantId: "fake-b" });
    const response = await fetch(input, init);
    served = await response.clone().json();
    return response;
  };

  const preview = await task(["route", id, "--assistant", "fake-b", "--json"], { fetchImpl });
  expect(preview.code, preview.err).toBe(0);
  expect(calls).toEqual([`POST /api/tasks/${id}/route`]);
  expect(JSON.parse(preview.out)).toEqual(served);
  expect(served).toMatchObject({ chosen: "fake-b", origin: "intake", ruleFired: "user-override" });
  const history = await task(["routing", id, "--json"]);
  expect(JSON.parse(history.out)).toEqual([{ id: expect.any(Number), chosen: "fake-b", at: expect.any(String), explanation: served }]);

  const text = await task(["route", id, "--assistant", "unknown"]);
  expect(text.code, text.err).toBe(0);
  expect(text.out).toContain("no assistant chosen");
  expect(text.out).toContain("override target failed hard filters");
  expect(text.out).toContain("Routing decision recorded. No run started.");
  expect(await detail()).toEqual(before);
  expect(plane.db.prepare("SELECT COUNT(*) AS count FROM runs").get()).toEqual({ count: 0 });
  expect((await task(["route", "missing"])).err).toContain("no task missing");
});

it("starts through the plane and recovers a lost response with the same run", async () => {
  plane = await bootPlane();
  const id = plane.built.tasks.create({ goal: "Document the parser module" }).taskId;
  const runs = () => plane!.db.prepare("SELECT id, assistant_id FROM runs WHERE task_id = ?").all(id);
  const preview = await task(["route", id, "--assistant", "fake-b", "--json"]);
  expect(preview.code, preview.err).toBe(0);
  expect(JSON.parse(preview.out).chosen).toBe("fake-b");
  expect(runs()).toEqual([]);

  const { seen, fetchImpl } = recorder([id]);
  const lost = await task(["start", id, "--json"], {
    async fetchImpl(input, init) {
      const response = await fetchImpl(input, init);
      expect(response.status).toBe(200);
      await response.text();
      throw new Error("Simulated response loss");
    },
  });
  expect(lost).toMatchObject({ code: 1, out: "", err: expect.stringContaining("Start outcome is ambiguous") });
  expect([...seen]).toEqual(COMMAND_ROUTES.start);
  expect(runs()).toEqual([{ id: expect.any(String), assistant_id: "fake-a" }]);

  const retry = await task(["start", id, "--json"]);
  expect(retry.code, retry.err).toBe(0);
  const response = JSON.parse(retry.out);
  expect(response).toMatchObject({ taskId: id, runId: expect.any(String), assistantId: "fake-a", replayed: true });
  expect(runs()).toEqual([{ id: response.runId, assistant_id: response.assistantId }]);
  expect((await task(["start", id])).out).toBe(`Previously started run ${response.runId} on fake-a`);
});

it("respects start confirmation and reports state conflicts and incomplete receipts", async () => {
  plane = await bootPlane();
  const id = plane.built.tasks.create({ goal: "Document the parser module" }).taskId;
  const digest = `sha256:${"a".repeat(64)}`;
  const drift = await task(["start", id, "--digest", digest]);
  expect(drift).toMatchObject({ code: 1, out: "", err: expect.stringContaining("route_changed") });
  expect(plane.db.prepare("SELECT id FROM runs WHERE task_id = ?").all(id)).toEqual([]);

  const { seen, fetchImpl } = recorder([id]);
  const incomplete = await task(["start", id, "--assistant", "fake-b", "--json"], {
    async fetchImpl(input, init) {
      const response = await fetchImpl(input, init);
      expect(response.status).toBe(200);
      await response.text();
      return Response.json({ taskId: id, runId: null, assistantId: null, replayed: true });
    },
  });
  expect(incomplete).toMatchObject({ code: 1, out: "", err: expect.stringContaining("Start outcome is ambiguous") });
  expect([...seen]).toEqual(COMMAND_ROUTES.start);
  const retry = await task(["start", id, "--assistant", "fake-b"]);
  expect(retry).toMatchObject({ code: 0, out: expect.stringMatching(/^Previously started run .+ on fake-b$/) });
  const conflict = await task(["start", id]);
  expect(conflict).toMatchObject({ code: 1, out: "", err: expect.stringContaining("idempotency_conflict") });

  const alreadyStarted = plane.built.tasks.create({ goal: "Document a different module" }).taskId;
  await start(alreadyStarted);
  const invalidState = await task(["start", alreadyStarted]);
  expect(invalidState).toMatchObject({ code: 1, out: "", err: expect.stringMatching(/invalid_state.*only CREATED tasks can start/) });
});

it("reports a queued start (202 resource_wait, API 2.24) as accepted, not as an ambiguous outcome", async () => {
  plane = await bootPlane();
  const id = plane.built.tasks.create({ goal: "Document the parser module" }).taskId;
  const queued = { queued: true, reason: "resource_wait", account: "claude:plane", limit: 1, liveOwners: 1, assistantId: "fake-a", taskId: id, state: "WAITING_RESOURCE", replayed: false };
  const stub = { async fetchImpl() { return Response.json(queued, { status: 202 }); } };
  const text = await task(["start", id], stub);
  expect(text).toMatchObject({ code: 0, err: "" });
  expect(text.out).toBe(`Queued ${id} on fake-a: its account is full, so it starts by itself when a slot frees`);
  const asJson = await task(["start", id, "--json"], stub);
  expect(asJson.code).toBe(0);
  expect(JSON.parse(asJson.out)).toMatchObject({ queued: true, reason: "resource_wait", taskId: id });
  // A 202 that is not a queued start is still an ambiguous outcome.
  const odd = await task(["start", id], { async fetchImpl() { return Response.json({ taskId: id }, { status: 202 }); } });
  expect(odd).toMatchObject({ code: 1, err: expect.stringContaining("Start outcome is ambiguous") });
});

describe("aos task reads against a real plane", () => {
  it("ls lists tasks as served; --attention and --state filter the served list, never re-derive it", async () => {
    plane = await bootPlane();
    const quiet = plane.built.tasks.create({ goal: "Document the parser module" }).taskId;
    const waiting = plane.built.tasks.create({ goal: "Add a typed helper to the parser [FAKE:APPROVAL]" }).taskId;
    const requested = awaitEvent(waiting, "approval.requested");
    await start(waiting);
    await requested;

    const { seen, fetchImpl } = recorder([]);
    const asJson = await task(["ls", "--json"], { fetchImpl });
    expect(asJson.code, asJson.err).toBe(0);
    expect([...seen]).toEqual([...COMMAND_ROUTES.ls!]);
    const served = (await plane.built.app.inject({ method: "GET", url: "/api/tasks", headers: auth() })).json() as Array<{ id: string; state: string; stage?: { value: string } }>;
    expect(JSON.parse(asJson.out)).toEqual(served);

    const text = await task(["ls"]);
    expect(text.out).toMatch(/^ID\s+STATE\s+STAGE\s+UPDATED\s+GOAL/);
    expect(text.out).toContain(quiet);
    const attention = await task(["ls", "--attention", "--json"]);
    expect(JSON.parse(attention.out)).toEqual(served.filter((t) => t.stage?.value === "needs-you"));
    const created = await task(["ls", "--state", "created", "--json"]);
    expect((JSON.parse(created.out) as Array<{ id: string }>).map((t) => t.id)).toEqual([quiet]);
    const working = await task(["ls", "--stage", "working", "--json"]);
    expect((JSON.parse(working.out) as Array<{ id: string }>).map((t) => t.id)).toEqual(served.filter((t) => t.stage?.value === "working").map((t) => t.id));

    // A needs-you row as the plane would serve it (a Harness session awaiting approval).
    const quietRow = served.find((t) => t.id === quiet)!;
    const row = { ...quietRow, id: "AG-needs", stage: { value: "needs-you", rule: "awaiting-approval" } };
    const canned: typeof fetch = async () => new Response(JSON.stringify([row, quietRow]), { status: 200 });
    const picked = await task(["ls", "--attention"], { fetchImpl: canned });
    expect(picked.out).toContain("AG-needs");
    expect(picked.out.split("\n")).toHaveLength(2);
  });

  it("show prints the detail, stage and the embedded provenance block, and --json adds them to the served detail", async () => {
    plane = await bootPlane();
    const id = plane.built.tasks.create({ goal: "Ship the feature [FAKE:LIMIT]" }).taskId;
    await start(id);
    await plane.built.orchestrator.waitForSettled(id);

    const { seen, fetchImpl } = recorder([id]);
    const asJson = await task(["show", id, "--json"], { fetchImpl });
    expect(asJson.code, asJson.err).toBe(0);
    expect([...seen].sort()).toEqual([...COMMAND_ROUTES.show!].sort());
    const body = JSON.parse(asJson.out) as Record<string, unknown> & { provenance: unknown; stage: unknown };
    const detail = (await plane.built.app.inject({ method: "GET", url: `/api/tasks/${id}`, headers: auth() })).json() as Record<string, unknown>;
    const provenance = (await plane.built.app.inject({ method: "GET", url: `/api/tasks/${id}/provenance`, headers: auth() })).json();
    const { provenance: p, stage, ...rest } = body;
    // API 2.17 serves the stage on the detail too; the CLI's list-read stage is the same value.
    const { stage: detailStage, ...detailRest } = detail;
    expect(rest).toEqual(detailRest);
    expect(stage).toEqual(detailStage);
    expect(p).toEqual(provenance);
    expect(stage).toMatchObject({ value: "done", rule: "terminal" });

    const text = await task(["show", id]);
    expect(text.code, text.err).toBe(0);
    expect(text.out).toContain(`Task ${id}`);
    expect(text.out).toContain("goal: Ship the feature [FAKE:LIMIT]");
    expect(text.out).toContain("stage done (terminal)");
    expect(text.out).toContain("Runs (2):");
    expect(text.out).not.toContain("Source idea:");
    expect(text.out).toContain("Provenance:");
    expect(text.out).toContain(`  Task ${id} · mode single · owner operator`);
    expect(text.out).toContain("[via handoff_record]");
  });

  it("show reads the recorded idea revision from the task detail", async () => {
    plane = await bootPlane();
    const { app } = plane.built;
    const ideaId = randomUUID();
    const url = `/api/mission-ideas/${ideaId}`;
    const draft = {
      title: "Source draft", goal: "Document the parser", stage: "ready_to_plan",
      success: "", question: "", referenceUrl: "",
    };
    const saved = await app.inject({ method: "PUT", url, headers: auth(), payload: { ...draft, expectedRevision: 0 } });
    expect(saved.statusCode, saved.body).toBe(200);

    const sourceIdea = { ideaId, revision: 1 };
    const created = await app.inject({
      method: "POST", url: "/api/tasks", headers: auth(), payload: { goal: draft.goal, sourceIdea },
    });
    expect(created.statusCode, created.body).toBe(201);
    const { taskId } = created.json();
    const updated = await app.inject({ method: "PUT", url, headers: auth(), payload: { ...draft, title: "Updated draft", expectedRevision: 1 } });
    expect(updated.json()).toMatchObject({ revision: 2 });

    const { seen, fetchImpl } = recorder([taskId]);
    const text = await task(["show", taskId], { fetchImpl });
    expect(text.code, text.err).toBe(0);
    expect(text.out).toContain(`Source idea: ${ideaId} · Revision 1`);
    expect([...seen].sort()).toEqual([...COMMAND_ROUTES.show!].sort());

    const machine = await task(["show", taskId, "--json"]);
    expect(machine.code, machine.err).toBe(0);
    expect(JSON.parse(machine.out)).toMatchObject({ sourceIdea });
  });

  it("events prints the served rows; --follow streams an approval to done and exits 0", async () => {
    plane = await bootPlane();
    const id = plane.built.tasks.create({ goal: "Add a typed helper to the parser [FAKE:APPROVAL]" }).taskId;
    const requested = awaitEvent(id, "approval.requested");
    await start(id);
    await requested;

    const { seen, fetchImpl } = recorder([id]);
    const following = task(["events", id, "--follow", "--json"], { fetchImpl });
    // Answer once the follower has subscribed, the way the web's Approve button does.
    await vi.waitFor(() => expect(seen).toContain("GET /api/tasks/:id/events"), { timeout: WAIT_LIMIT_MS });
    const rows = (await plane.built.app.inject({ method: "GET", url: `/api/tasks/${id}/events`, headers: auth() })).json() as TaskEvent[];
    const ask = rows.find((e) => e.type === "approval.requested")!;
    const requestId = (ask.payload as { requestId: string }).requestId;
    const answered = await plane.built.app.inject({ method: "POST", url: `/api/tasks/${id}/input`, headers: auth(), payload: { kind: "approval", requestId, approved: true } });
    expect(answered.statusCode, answered.body).toBeLessThan(300);

    const r = await following;
    expect(r.code, r.err).toBe(0);
    expect([...seen].sort()).toEqual([...COMMAND_ROUTES["events --follow"]!].sort());
    const lines = r.out.split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines.some((l) => l.type === "approval.requested")).toBe(true);
    const last = lines.at(-1) as { kind: string; state: { state: string; stage: { value: string } } };
    expect(last).toMatchObject({ kind: "state", state: { state: "COMPLETED", stage: { value: "done" } } });
    // No live event repeats a backlog row.
    const keys = lines.map((l) => (l.kind === "event" ? `${(l.event as { runId: string; seq: number }).runId}:${(l.event as { seq: number }).seq}` : l.run_id ? `${l.run_id as string}:${l.seq as number}` : null)).filter(Boolean);
    expect(new Set(keys).size).toBe(keys.length);

    const once = await task(["events", id, "--json"]);
    expect(JSON.parse(once.out)).toEqual((await plane.built.app.inject({ method: "GET", url: `/api/tasks/${id}/events`, headers: auth() })).json());
    const full = JSON.parse(once.out) as TaskEvent[];
    const cursor = full[0]!;
    const path = `/api/tasks/${id}/events`;
    const query = new URLSearchParams({ "since-seq": JSON.stringify({ [cursor.run_id]: cursor.seq }) });
    const resumed = await plane.built.app.inject({ method: "GET", url: `${path}?${query}`, headers: auth() });
    expect(resumed.statusCode, resumed.body).toBe(200);
    expect(resumed.json()).toEqual(full.filter(event => event.run_id !== cursor.run_id || event.seq > cursor.seq));
    expect((await plane.built.app.inject({ method: "GET", url: `${path}?since-seq=%7B%22run%22%3A-1%7D`, headers: auth() })).statusCode).toBe(400);
    const text = await task(["events", id]);
    expect(text.out).toMatch(/approval\.requested/);
    // A done task: backlog, then the plane's connect-time state frame ends it.
    const again = await task(["events", id, "--follow"]);
    expect(again.code, again.err).toBe(0);
    expect(again.out.split("\n").at(-1)).toBe("-- state COMPLETED · stage done (terminal)");
  });

  it("verdict reads the last run's verification where the web does, with the web's label", async () => {
    plane = await bootPlane();
    const id = plane.built.tasks.create({ goal: "Document the parser module" }).taskId;
    const before = await task(["verdict", id, "--json"]);
    expect(before.code, before.err).toBe(0);
    expect(JSON.parse(before.out)).toMatchObject({ taskId: id, run: null, verdict: null });
    await start(id);
    await plane.built.orchestrator.waitForSettled(id);

    const runId = (plane.db.prepare("SELECT id FROM runs WHERE task_id = ?").get(id) as { id: string }).id;
    const { seen, fetchImpl } = recorder([id, runId]);
    const r = await task(["verdict", id, "--json"], { fetchImpl });
    expect(r.code, r.err).toBe(0);
    const v = JSON.parse(r.out) as TaskVerdict;
    expect(v).toMatchObject({ taskId: id, state: "COMPLETED", stage: { value: "done" }, run: { id: runId, assistantId: "fake-a" } });
    for (const route of seen) expect(COMMAND_ROUTES.verdict).toContain(route);
    // Exactly one of the two verification sources is read for one run.
    expect(seen.has("GET /api/sessions/:id")).toBe(true);
    expect(seen.has("GET /api/tasks/:id/events")).toBe(v.source === "event");
    if (v.verification) expect(v.verdict?.label).toBe(v.verification.passed ? "passed" : v.verdict?.label);
    const text = await task(["verdict", id]);
    expect(text.code, text.err).toBe(0);
    expect(text.out).toContain(`Task ${id} · state COMPLETED · stage done (terminal)`);
    expect(text.out).toContain(`Run ${runId} (fake-a)`);
  });

  it("an unknown task exits 1 with a plain message; usage errors exit 2", async () => {
    plane = await bootPlane();
    for (const cmd of ["show", "events", "verdict"]) {
      const r = await task([cmd, "nope"]);
      expect(r.code, cmd).toBe(1);
      expect(r.err).toMatch(new RegExp(`aos task ${cmd}: no task nope`));
    }
    expect((await task(["events", "nope", "--follow"])).err).toMatch(/no task nope/);
    expect((await task(["ls", "extra"])).code).toBe(2);
    expect((await task(["show"])).code).toBe(2);
    expect((await task(["show", "x", "--follow"])).code).toBe(2);
    expect((await task(["show", "x", "--attention"])).code).toBe(2);
    const help = await task(["--help"]);
    for (const route of Object.values(COMMAND_ROUTES).flat()) expect(help.out).toContain(route.replace("GET ", ""));
    expect(help.out).toContain("Exit codes: 0 ok");
  });
});

describe("verdictText", () => {
  const base: TaskVerdict = { taskId: "t-1", state: "COMPLETED", stage: { value: "done", rule: "terminal" }, run: { id: "run-1", assistantId: "fake-a", state: "COMPLETED", endedAt: "2026-11-21T10:00:00.000Z" }, source: "session", outcome: "completed", verification: null, verdict: null };

  it("says blocked when only blocked required checks fail, and counts skipped", () => {
    const text = verdictText({
      ...base,
      verification: { passed: false, checks: [
        { name: "pnpm test", required: true, passed: false, summary: "pnpm is not installed: run corepack enable", status: "blocked" },
        { name: "lint", required: false, passed: false, summary: "read-only workspace", status: "skipped" },
      ] },
      verdict: { label: "blocked", skipped: 1, blocked: 1 },
    });
    expect(text).toContain("Verification: BLOCKED (1 skipped)");
    expect(text).toMatch(/blocked\s+pnpm test\s+required\s+pnpm is not installed/);
    expect(text).toMatch(/skipped\s+lint\s+not required/);
  });

  it("prints the plane's tested revision and freshness under the verdict (API 2.22), and nothing when absent", () => {
    const verification = { passed: true, checks: [{ name: "project test", required: true, passed: true, summary: "ok", status: "passed" as const }] };
    const verdict = { label: "passed" as const, skipped: 0, blocked: 0 };
    const stale = verdictText({ ...base, verification, verdict, evidence: {
      testedSha: "0123456789abcdef0123456789abcdef01234567", source: "checkpoint", freshness: "stale",
      staleReasons: ["head_moved", "superseded_by_acceptance"], verifier: "worktree-scripts", basis: "plane-records" } });
    expect(stale).toContain("Evidence: tested 0123456789ab (stale: head moved, superseded by acceptance); checks from the worktree's own scripts; as of plane records, worktree not probed");
    expect(evidenceText({ testedSha: null, source: "unrecorded", freshness: "unknown", staleReasons: [], verifier: "none", basis: "plane-records" }))
      .toBe("Evidence: tested revision unrecorded (unknown); as of plane records, worktree not probed");
    expect(verdictText({ ...base, verification, verdict })).not.toContain("Evidence:");
  });

  it("names a run with no verification and a run that has not ended", () => {
    expect(verdictText(base)).toContain("No verification recorded for this run.");
    expect(verdictText({ ...base, run: { ...base.run!, endedAt: null } })).toContain("has not ended, so there is no verdict yet");
  });
});
