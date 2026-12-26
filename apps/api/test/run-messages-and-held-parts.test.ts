/**
 * Integration acceptance, Phase B: a message to an agent whose run was stopped or handed to another
 * agent, and a split that waits for its owner across a restart of the plane. Real server and Harness,
 * fake providers.
 */
import { afterEach, describe, expect, it } from "vitest";
import { FakeSessionInputAdapter } from "@agent-plane/adapters";
import { buildServer } from "../src/server.js";
import { bootRig, type Rig } from "./helpers/composer-cockpit.js";
import { eventually } from "./helpers/wait.js";

let rig: Rig | undefined;
afterEach(async () => { await rig?.built.orchestrator.shutdown(); await rig?.close(); rig = undefined; });

const call = async (method: "GET" | "POST", url: string, payload?: object) => {
  const r = await rig!.built.app.inject({ method, url, headers: rig!.auth(), ...(payload ? { payload } : {}) });
  return { status: r.statusCode, body: r.json() as Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
};
const task = (id: string) => rig!.built.tasks.get(id)!;
const reaches = (id: string, state: string) => eventually(() => expect(task(id).state).toBe(state));
const runsOf = (id: string) => rig!.db.prepare("SELECT id, session_state AS state FROM runs WHERE task_id = ? ORDER BY started_at, rowid").all(id) as Array<{ id: string; state: string }>;

describe("a message to an agent", () => {
  const boot = async () => {
    const adapter = new FakeSessionInputAdapter();
    rig = await bootRig({
      enabled: false, assistants: { "fake-a": { provider: "fake" }, "fake-b": { provider: "fake" } } as never,
      configure: (c) => { c.policy.approvalMode = "prompt-on-escalation"; c.sessionInput = { ...c.sessionInput, enabled: true }; },
      serverDeps: { sessionInputAdapters: () => adapter },
    });
    return adapter;
  };
  const begin = async (goal: string) => {
    const id = (await call("POST", "/api/tasks", { goal, repoPath: rig!.repo })).body.taskId as string;
    expect((await call("POST", `/api/tasks/${id}/start`, { assistantId: "fake-a" })).status).toBe(200);
    return id;
  };
  const waiting = (id: string, run: number) => eventually(() => expect(runsOf(id)[run]?.state).toBe("AWAITING_APPROVAL"));
  const send = (session: string, clientMessageId: string) => call("POST", `/api/sessions/${session}/inputs`, { clientMessageId, text: "use the other file" });
  const message = (id: string) => rig!.db.prepare("SELECT * FROM session_inputs WHERE client_message_id = ?").get(id) as Record<string, unknown>;

  it("written while it waits for an approval is not delivered when the mission is stopped", async () => {
    const adapter = await boot();
    const id = await begin("[FAKE:BASH:npm test]");
    await waiting(id, 0);
    const session = runsOf(id)[0]!.id;
    expect(await send(session, "m1")).toMatchObject({ status: 202, body: { state: "queued", reason: "approval_pending" } });
    expect((await call("POST", `/api/tasks/${id}/cancel`, {})).status).toBe(200);
    await reaches(id, "CANCELLED");
    await eventually(() => expect(message("m1")).toMatchObject({ state: "rejected", delivery_unknown: 0 }));
    expect(await send(session, "m2")).toMatchObject({ status: 422, body: { state: "rejected", reason: expect.stringMatching(/^session_cancelled:/) } });
    expect(adapter.received(session)).toEqual([]);
  });

  it("is taken by the agent that has the mission now, and refused for the one that handed it over", async () => {
    await boot();
    const id = await begin("[FAKE:BASH:npm test] [FAKE:LIMIT]");
    await waiting(id, 0);
    const old = runsOf(id)[0]!.id;
    const ask = rig!.db.prepare("SELECT provider_request_id AS r FROM approvals WHERE session_id = ?").get(old) as { r: string };
    await call("POST", `/api/tasks/${id}/input`, { kind: "approval", requestId: ask.r, approved: true });
    await waiting(id, 1);
    expect(await send(old, "m1")).toMatchObject({ status: 422, body: { state: "rejected", reason: "session_failed:YIELDED" } });
    expect(await send(runsOf(id)[1]!.id, "m2")).toMatchObject({ status: 202, body: { sessionId: runsOf(id)[1]!.id, state: "queued" } });
    await call("POST", `/api/tasks/${id}/cancel`, {});
  });
});

describe("a split whose next part is held for its owner", () => {
  const held = async () => {
    rig = await bootRig({ enabled: false, assistants: { "fake-a": { provider: "fake" } } });
    const id = rig.built.tasks.create({ goal: "Implement the quota helper, add regression tests and write a short release note", repoPath: rig.repo }).taskId;
    const { planDigest } = (await call("GET", `/api/tasks/${id}/plan`)).body;
    const made = await call("POST", `/api/tasks/${id}/plan`, { planDigest });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const parts = (made.body.parts as Array<{ taskId: string }>).map((p) => p.taskId) as [string, string, string];
    expect((await call("POST", `/api/tasks/${parts[0]}/start`, {})).status).toBe(200);
    await reaches(parts[1], "WAITING_INPUT");
    return { id, parts };
  };

  it("is still held after the plane restarted, and starts once when the owner says so", async () => {
    const { parts } = await held();
    await rig!.built.orchestrator.shutdown();
    await rig!.built.app.close();
    rig!.built = buildServer({ config: rig!.config, db: rig!.db });
    rig!.built.registry.init();
    await rig!.built.registry.syncAll();
    await rig!.built.app.ready();
    await rig!.built.orchestrator.reconcileOnBoot();
    await rig!.built.scheduler.tick();
    expect([task(parts[1]).state, task(parts[1]).pause_kind, task(parts[2]).state]).toEqual(["WAITING_INPUT", "dependency_unchanged", "WAITING_RESOURCE"]);
    const wait = await call("POST", `/api/tasks/${parts[1]}/wait`, { kind: "time", notBefore: new Date(Date.now() + 60_000).toISOString() });
    const now = await Promise.all([1, 2].map(() => call("POST", `/api/tasks/${parts[1]}/run-now`, { generation: wait.body.generation })));
    expect(now.map((n) => n.status).sort()).toEqual([200, 409]);
    await reaches(parts[1], "COMPLETED");
    expect(runsOf(parts[1])).toHaveLength(1);
    await reaches(parts[2], "WAITING_INPUT"); // held in turn: part 2 changed no file either
  });

  it("ends with the whole mission when its parent is cancelled", async () => {
    const { id, parts } = await held();
    expect((await call("POST", `/api/tasks/${id}/cancel`, {})).body).toEqual({ ok: true, stillRunning: [] });
    await eventually(() => expect([id, ...parts].map((p) => task(p).state)).toEqual(["CANCELLED", "COMPLETED", "CANCELLED", "CANCELLED"]));
    await rig!.built.scheduler.tick();
    expect(parts.map((p) => runsOf(p).length)).toEqual([1, 0, 0]);
  });
});
