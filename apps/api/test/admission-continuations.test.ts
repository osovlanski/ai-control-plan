/**
 * Agentic OS Phase 1, slice C2b-2: the workspace admission hold across work that continues a task.
 *
 * Manual handoff, automatic failover, context continuation, approvals and session input. As in
 * `admission-scheduler.test.ts`, a second connection (`peer`) is the custodian that closes the workspace
 * (`hold`), or closes and reopens it (`cycle`), at an exact point of an asynchronous path.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeSessionInputAdapter } from "@agent-plane/adapters";
import type { AssistantId } from "@agent-plane/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { credentialPath, readCredential } from "../src/auth/credential-file.js";
import { loadConfig, type ResolvedConfig } from "../src/config.js";
import { openDb, type Db } from "../src/db/index.js";
import { readAdmission, recordAdmission } from "../src/db/workspace-admission.js";
import { configureExitProofs, stopExitWatches } from "../src/modules/attempts.js";
import { FakeExitEvidence, setExitEvidence } from "../src/modules/exit-evidence.js";
import { SessionStore } from "../src/modules/harness/session-store.js";
import { TaskAdmission } from "../src/modules/task-admission.js";
import { buildGuardedServer, type BuiltServer } from "../src/server.js";
import { seedSession } from "./helpers/session-input.js";

const A = "fake-a" as AssistantId; const B = "fake-b" as AssistantId;
let home = ""; let db: Db; let peer: Db; let config: ResolvedConfig; let built: BuiltServer; let admission: TaskAdmission;
let input: FakeSessionInputAdapter;
let operations = 0;
/** Runs once, after the request was authenticated and before its handler. */
let between: (() => void) | undefined;

function move(action: "close" | "settle" | "reopen") {
  recordAdmission(peer, { workspace: config.workspace, operation: `op-${++operations}`, actor: "operator", reason: "maintenance", action, expected: readAdmission(peer, config.workspace) });
}
const hold = () => { move("close"); move("settle"); };
const cycle = () => { hold(); move("reopen"); };
const reopen = () => { if (readAdmission(peer, config.workspace).phase !== "open") move("reopen"); };
const races = [["held", hold], ["closed and reopened", cycle]] as const;

async function boot(opts: { harness?: boolean; resources?: Record<string, number> } = {}) {
  home = mkdtempSync(join(tmpdir(), "admission-continuations-"));
  config = loadConfig({ AGENT_PLANE_HOME: home });
  config.assistants = { [A]: { provider: "fake" }, [B]: { provider: "fake" } };
  config.execution.harnessModes.single = opts.harness ?? true;
  config.scheduler = { ...config.scheduler, enabled: true, resources: opts.resources ?? {} };
  config.repoAllowlist = [...config.repoAllowlist, join(home, "repo")];
  config.policy.approvalMode = "prompt-on-escalation";
  config.sessionInput = { ...config.sessionInput, enabled: true };
  db = openDb(config.dbPath);
  peer = openDb(config.dbPath);
  recordAdmission(peer, { workspace: config.workspace, operation: `op-${++operations}`, actor: "operator", reason: "fixture", action: "initialize", prior: "open", expected: null });
  move("reopen");
  admission = new TaskAdmission(db, config.workspace);
  input = new FakeSessionInputAdapter();
  built = buildGuardedServer({ config, db, sessionInputAdapters: (id) => (id === A ? input : undefined), registerExtraRoutes(app) {
    app.addHook("preHandler", async () => { const run = between; between = undefined; run?.(); });
  } });
  built.registry.init();
  await built.registry.syncAll();
  setExitEvidence(db, new FakeExitEvidence());
  configureExitProofs(db, { watchMs: 5 });
}
const post = (url: string, payload: Record<string, unknown> = {}) => built.app.inject({
  method: "POST", url, payload, headers: { authorization: `Bearer ${readCredential(credentialPath(config.dir)).secrets[0]!.secret}` },
});
const refused = { error: "task admission blocked", reason: "admission_blocked", retryable: false };
const create = (goal: string) => db.transaction(() => built.tasks.create({ goal }, admission.capture()).taskId).immediate();
const state = (id: string) => { const row = built.tasks.get(id)!; return { state: row.state, pause: row.pause_kind }; };
const all = (sql: string, ...args: unknown[]) => peer.prepare(sql).all(...args) as Record<string, unknown>[];
const calls = (who: AssistantId) => vi.spyOn(built.registry.adapter(who), "start");
async function drain() { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); }
async function until(what: () => boolean, label: string) {
  for (let i = 0; i < 1500; i++) { if (what()) return; await new Promise((r) => setTimeout(r, 2)); }
  throw new Error(`timed out waiting for ${label}`);
}
const reaches = (id: string, ...states: string[]) => until(() => states.includes(built.tasks.get(id)!.state), `${id} to reach ${states.join(" or ")}, it is ${JSON.stringify(state(id))}`);
/** Runs `change` once, right after the continuation was routed and before the task moves. */
function afterRouting(change: () => void) {
  const route = built.orchestrator.routeTask.bind(built.orchestrator);
  vi.spyOn(built.orchestrator, "routeTask").mockImplementationOnce((...args) => { const routed = route(...args); change(); return routed; });
}
/** Runs `change` once, at the last point before the entry commit of the next start that a test can reach. */
function beforeEntry(harness: boolean, change: () => void) {
  let armed = true;
  const once = () => { if (armed) { armed = false; change(); } };
  if (harness) {
    const enter = SessionStore.prototype.enterProvider;
    vi.spyOn(SessionStore.prototype, "enterProvider").mockImplementation(function (this: SessionStore, ...args) { once(); return enter.apply(this, args); });
  } else {
    const start = built.orchestrator.startTask.bind(built.orchestrator);
    vi.spyOn(built.orchestrator, "startTask").mockImplementation((...args) => { once(); return start(...args); });
  }
}
/** What the operator can do with a held continuation: defer it again once the workspace is open. */
async function continues(id: string) {
  reopen();
  await built.scheduler.tick(); await drain();
  expect(state(id)).toEqual({ state: "WAITING_INPUT", pause: "harness_error" }); // a reopen alone continues nothing
  const res = await post(`/api/tasks/${id}/wait`, { kind: "time", notBefore: new Date().toISOString() });
  expect(res.json()).toMatchObject({ state: "active", checkpointId: expect.any(String) });
  await built.scheduler.tick();
  await reaches(id, "COMPLETED");
}

afterEach(async () => {
  between = undefined;
  if (built) { await built.orchestrator.shutdown(); await built.app.close(); }
  if (db?.open) { stopExitWatches(db); db.close(); }
  if (peer?.open) peer.close();
  if (home) rmSync(home, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe.each([true, false])("automatic failover (Harness=%s)", (harness) => {
  it.each(["start", "wait"])("continues under the ticket the failed attempt entered with, also after an earlier reopen (%s)", async (how) => {
    await boot({ harness }); cycle();
    const id = create("work [FAKE:FAIL]");
    if (how === "start") expect((await post(`/api/tasks/${id}/start`)).statusCode).toBe(200);
    else { await post(`/api/tasks/${id}/wait`, { kind: "time", notBefore: new Date().toISOString() }); await built.scheduler.tick(); }
    await reaches(id, "COMPLETED", "WAITING_INPUT", "FAILED");
    expect(state(id).state).toBe("COMPLETED");
    expect(all("SELECT assistant_id FROM runs WHERE task_id = ?", id)).toHaveLength(2);
  });

  describe.each(["[FAKE:FAIL]", "[FAKE:LIMIT]"])("after %s", (marker) => {
    it.each(races)("starts nobody when the workspace was %s while the first assistant ran", async (_name, change) => {
      await boot({ harness });
      const adapter = built.registry.adapter(A); const start = adapter.start.bind(adapter);
      vi.spyOn(adapter, "start").mockImplementationOnce((spec) => { change(); return start(spec); });
      const second = calls(B);
      const id = create(`work ${marker}`);
      const route = vi.spyOn(built.orchestrator, "routeTask");
      await post(`/api/tasks/${id}/start`, { assistantId: A });
      await reaches(id, "WAITING_INPUT", "COMPLETED", "FAILED");
      expect(state(id)).toEqual({ state: "WAITING_INPUT", pause: "harness_error" });
      expect(second).not.toHaveBeenCalled();
      expect(route.mock.calls.filter(([, origin]) => origin === "failover")).toEqual([]);
      // The work it did is checkpointed, and no handoff is recorded that did not happen.
      expect(all("SELECT 1 FROM checkpoints WHERE task_id = ? AND run_id IS NOT NULL", id).length).toBeGreaterThan(0);
      expect(all("SELECT 1 FROM handoffs WHERE task_id = ? AND trigger != 'harness'", id)).toEqual([]);
      await continues(id);
    });
  });

  it.each(races)("does not move the task on when the workspace is %s while it routes", async (_name, change) => {
    await boot({ harness });
    const second = calls(B);
    const id = create("work [FAKE:FAIL]");
    const adapter = built.registry.adapter(A); const start = adapter.start.bind(adapter);
    vi.spyOn(adapter, "start").mockImplementationOnce((spec) => { afterRouting(change); return start(spec); });
    await post(`/api/tasks/${id}/start`, { assistantId: A });
    await reaches(id, "WAITING_INPUT", "COMPLETED", "FAILED");
    expect(state(id)).toEqual({ state: "WAITING_INPUT", pause: "harness_error" });
    expect(all("SELECT 1 FROM runs WHERE task_id = ?", id)).toHaveLength(1);
    expect(second).not.toHaveBeenCalled();
    await continues(id);
  });

  it.each(races)("is refused at provider entry when the workspace is %s after the handoff was recorded", async (_name, change) => {
    await boot({ harness });
    const second = calls(B);
    const id = create("work [FAKE:FAIL]");
    const adapter = built.registry.adapter(A); const start = adapter.start.bind(adapter);
    vi.spyOn(adapter, "start").mockImplementationOnce((spec) => { beforeEntry(harness, change); return start(spec); });
    await post(`/api/tasks/${id}/start`, { assistantId: A });
    await reaches(id, "WAITING_INPUT", "COMPLETED", "FAILED");
    expect(state(id)).toEqual({ state: "WAITING_INPUT", pause: "harness_error" });
    expect(second).not.toHaveBeenCalled();
    await continues(id);
  });
});

describe("a limit with every other assistant cooling down", () => {
  it("still becomes a quota wait under a hold, which a tick after the reopen serves", async () => {
    await boot(); const second = calls(B);
    built.cooldowns.penalize(B, "limit", "fixture", new Date(Date.now() + 3_600_000).toISOString());
    const adapter = built.registry.adapter(A); const start = adapter.start.bind(adapter);
    vi.spyOn(adapter, "start").mockImplementationOnce((spec) => { hold(); return start(spec); });
    const id = create("work [FAKE:LIMIT]");
    await post(`/api/tasks/${id}/start`, { assistantId: A });
    await reaches(id, "WAITING_RESOURCE", "WAITING_INPUT");
    expect(built.scheduler.condition(id)).toMatchObject({ state: "active", kind: "quota", checkpointId: expect.any(String) });
    expect(second).not.toHaveBeenCalled();
  });
});

describe("a context continuation", () => {
  /** A session that yields at critical context pressure; its successor starts below it. */
  async function yielding(change?: () => void) {
    await boot();
    const repo = join(home, "repo"); mkdirSync(repo);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo });
    git("init", "-q", "-b", "main"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@agent-plane.test"); git("commit", "-q", "--allow-empty", "-m", "initial");
    const adapter = built.registry.adapter(A); const start = adapter.start.bind(adapter);
    const provider = vi.spyOn(adapter, "start").mockImplementationOnce((spec) => { change?.(); return start(spec); });
    const id = db.transaction(() => built.tasks.create({ goal: "work [FAKE:CONTEXT:0.96>0.3]", repoPath: repo, overrides: { assistantId: A } }, admission.capture()).taskId).immediate();
    await post(`/api/tasks/${id}/start`, { assistantId: A });
    return { id, provider };
  }

  it("goes on at once under the ticket of the session that yielded", async () => {
    const { id, provider } = await yielding();
    await reaches(id, "COMPLETED", "WAITING_INPUT", "FAILED");
    expect(state(id).state).toBe("COMPLETED");
    expect(provider).toHaveBeenCalledTimes(2);
  });

  it.each(races)("stays a wait when the workspace was %s while it ran, and a later tick grants it", async (_name, change) => {
    const { id, provider } = await yielding(change);
    await reaches(id, "WAITING_RESOURCE", "WAITING_INPUT"); await drain();
    expect(built.scheduler.condition(id)).toMatchObject({ state: "active", origin: "context-yield", checkpointId: expect.any(String) });
    expect(all("SELECT 1 FROM dispatches WHERE task_id = ?", id)).toEqual([]);
    expect(provider).toHaveBeenCalledTimes(1);
    reopen(); await built.scheduler.tick();
    await reaches(id, "COMPLETED");
  });

  it.each(races)("refused at provider entry when the workspace is %s can be deferred again", async (_name, change) => {
    // The refused session is now the newest run, so the wait must name its checkpoint and not the one it was for.
    const { id, provider } = await yielding(() => beforeEntry(true, change));
    await reaches(id, "WAITING_INPUT", "COMPLETED", "FAILED");
    expect(provider).toHaveBeenCalledTimes(1);
    await continues(id);
    expect(provider).toHaveBeenCalledTimes(2);
  });
});

describe.each([true, false])("a manual handoff (Harness=%s)", (harness) => {
  /** A live source that waits on an approval, so it is still running when the handoff arrives. */
  async function running() {
    await boot({ harness });
    const id = create("work [FAKE:APPROVAL]");
    await post(`/api/tasks/${id}/start`, { assistantId: A });
    await until(() => all("SELECT 1 FROM events WHERE type = 'approval.requested'").length > 0, "the approval request");
    const adapter = built.registry.adapter(B); const start = adapter.start.bind(adapter);
    const second = vi.spyOn(adapter, "start").mockImplementation((spec) => start({ ...spec, prompt: spec.prompt.replaceAll("[FAKE:APPROVAL]", "") }));
    return { id, second };
  }

  it("runs under its own request's ticket, whatever generation the source began in", async () => {
    const { id } = await running(); cycle();
    const res = await post(`/api/tasks/${id}/handoff`, { to: B });
    expect({ status: res.statusCode, body: res.json() }).toMatchObject({ status: 200, body: { assistantId: B } });
    await reaches(id, "COMPLETED", "WAITING_INPUT");
    expect(state(id).state).toBe("COMPLETED");
  });

  it.each(races)("leaves its source running when the workspace is %s after it arrived", async (_name, change) => {
    const { id, second } = await running();
    const cancel = vi.spyOn(built.registry.adapter(A), "cancel");
    between = change;
    const res = await post(`/api/tasks/${id}/handoff`, { to: B });
    expect({ status: res.statusCode, body: res.json() }).toEqual({ status: 409, body: refused });
    await drain();
    expect(state(id).state).toBe("RUNNING");
    expect(cancel).not.toHaveBeenCalled();
    expect(second).not.toHaveBeenCalled();
    expect(all("SELECT 1 FROM checkpoints WHERE reason = 'handoff'")).toEqual([]);
    expect(all("SELECT 1 FROM handoffs")).toEqual([]);
  });

  it.each(races)("parks the drained task with its checkpoint when the workspace is %s while it routes", async (_name, change) => {
    const { id, second } = await running();
    afterRouting(change);
    const res = await post(`/api/tasks/${id}/handoff`, { to: B });
    expect({ status: res.statusCode, body: res.json() }).toEqual({ status: 409, body: refused });
    expect(state(id)).toEqual({ state: "WAITING_INPUT", pause: "harness_error" });
    expect(second).not.toHaveBeenCalled();
    expect(all("SELECT 1 FROM handoffs WHERE trigger = 'manual'")).toEqual([]);
    expect(built.scheduler.handoffPark(id)).toMatchObject({ checkpointId: expect.any(String), continuation: { to: B, from: A } });
    reopen();
    // The park kept what was asked: the same handoff goes ahead under the new request.
    const again = await post(`/api/tasks/${id}/run-now`);
    expect({ status: again.statusCode, body: again.json() }).toMatchObject({ status: 200, body: { outcome: "dispatched" } });
    await reaches(id, "COMPLETED");
    expect(second).toHaveBeenCalledTimes(1);
  });

  it.each(races)("routes nothing when the workspace is %s while its source drains", async (_name, change) => {
    const { id, second } = await running();
    const route = vi.spyOn(built.orchestrator, "routeTask");
    const make = built.checkpoints.create.bind(built.checkpoints);
    vi.spyOn(built.checkpoints, "create").mockImplementation(async (...args) => { const cp = await make(...args); if (args[2] === "handoff") change(); return cp; });
    expect((await post(`/api/tasks/${id}/handoff`, { to: B })).json()).toEqual(refused);
    vi.mocked(built.checkpoints.create).mockRestore();
    expect(state(id)).toEqual({ state: "WAITING_INPUT", pause: "harness_error" });
    expect(route).not.toHaveBeenCalled();
    expect(second).not.toHaveBeenCalled();
  });

  it.each(races)("is refused at provider entry when the workspace is %s after it was recorded", async (_name, change) => {
    const { id, second } = await running();
    beforeEntry(harness, change);
    const res = await post(`/api/tasks/${id}/handoff`, { to: B });
    expect(res.statusCode).toBe(harness ? 200 : 409);
    if (!harness) expect(res.json()).toEqual(refused);
    await reaches(id, "WAITING_INPUT", "COMPLETED");
    expect(state(id)).toEqual({ state: "WAITING_INPUT", pause: "harness_error" });
    expect(second).not.toHaveBeenCalled();
    reopen();
    // The refused session was B's, so repeating the handoff would exclude B: the Harness task is deferred again instead.
    if (harness) { await post(`/api/tasks/${id}/wait`, { kind: "time", notBefore: new Date().toISOString() }); built.cooldowns.penalize(A, "failure", "fixture"); await built.scheduler.tick(); }
    else expect((await post(`/api/tasks/${id}/handoff`, { to: B })).statusCode).toBe(200);
    await reaches(id, "COMPLETED");
  });
});

describe("a continuation that owes a pool a slot", () => {
  it.each(races)("asked for by hand writes no wait when the workspace is %s after its source was drained", async (_name, change) => {
    await boot({ resources: { build: 1 } }); const second = calls(B);
    const id = create("work [FAKE:APPROVAL]");
    await post(`/api/tasks/${id}/wait`, { kind: "resource", resource: "build", units: 1 });
    await built.scheduler.tick();
    await until(() => all("SELECT 1 FROM approvals WHERE state = 'pending'").length > 0, "the approval request");
    const make = built.checkpoints.create.bind(built.checkpoints);
    vi.spyOn(built.checkpoints, "create").mockImplementation(async (...args) => { const cp = await make(...args); if (args[2] === "handoff") change(); return cp; });
    const res = await post(`/api/tasks/${id}/handoff`, { to: B });
    vi.mocked(built.checkpoints.create).mockRestore();
    expect({ status: res.statusCode, body: res.json() }).toEqual({ status: 409, body: refused });
    expect(state(id)).toEqual({ state: "WAITING_INPUT", pause: "harness_error" });
    expect(all("SELECT 1 FROM wait_conditions WHERE state = 'active'")).toEqual([]);
    expect(all("SELECT 1 FROM handoffs WHERE trigger = 'manual'")).toEqual([]);
    expect(second).not.toHaveBeenCalled();
  });

  it.each(races)("keeps its place as a wait when the workspace is %s, and a later tick grants it", async (_name, change) => {
    await boot({ resources: { build: 1 } });
    const second = calls(B);
    const adapter = built.registry.adapter(A); const start = adapter.start.bind(adapter);
    vi.spyOn(adapter, "start").mockImplementationOnce((spec) => { change(); return start(spec); });
    const id = create("work [FAKE:FAIL]");
    await post(`/api/tasks/${id}/wait`, { kind: "resource", resource: "build", units: 1 });
    await built.scheduler.tick();
    await until(() => built.scheduler.condition(id)?.generation === 2, "the failover to be deferred");
    await drain();
    expect(built.scheduler.condition(id)).toMatchObject({ state: "active", kind: "resource", continuation: { trigger: "failure" }, checkpointId: expect.any(String) });
    expect(second).not.toHaveBeenCalled();
    reopen(); await built.scheduler.tick();
    await reaches(id, "COMPLETED");
  });

  it("is granted at once, under the ticket of what asked for it, while the workspace stays open", async () => {
    await boot({ resources: { build: 1 } });
    const tick = vi.spyOn(built.scheduler, "tick");
    const id = create("work [FAKE:FAIL]");
    await post(`/api/tasks/${id}/wait`, { kind: "resource", resource: "build", units: 1 });
    await post(`/api/tasks/${id}/run-now`);
    await reaches(id, "COMPLETED");
    expect(tick).not.toHaveBeenCalled();
  });
});

describe.each([true, false])("an approval (Harness=%s)", (harness) => {
  async function asked() {
    await boot({ harness });
    const id = create("work [FAKE:APPROVAL]");
    await post(`/api/tasks/${id}/start`, { assistantId: A });
    const events = () => all("SELECT payload FROM events WHERE type = 'approval.requested'");
    await until(() => events().length > 0 && (!harness || all("SELECT 1 FROM approvals WHERE state = 'pending'").length > 0), "the approval request");
    const requestId = (JSON.parse(events()[0]!.payload as string) as { requestId: string }).requestId;
    return { id, answer: (approved: boolean) => post(`/api/tasks/${id}/input`, { kind: "approval", requestId, approved }) };
  }

  it.each(races)("is not granted when the workspace is %s after it was sent, and stays open", async (_name, change) => {
    const { id, answer } = await asked();
    const sent = vi.spyOn(built.registry.adapter(A), "send" as never);
    between = change;
    const res = await answer(true);
    expect({ status: res.statusCode, body: res.json() }).toEqual({ status: 409, body: refused });
    await drain();
    expect(sent).not.toHaveBeenCalled();
    if (harness) expect(all("SELECT state, decision FROM approvals")).toEqual([{ state: "pending", decision: null }]);
    expect(state(id).state).toBe("RUNNING");
    reopen();
    expect((await answer(true)).json()).toEqual({ ok: true });
    await reaches(id, "COMPLETED");
  });

  it("is refused under a hold, and a denial is delivered", async () => {
    const { answer } = await asked();
    const sent = vi.spyOn(built.registry.adapter(A), "send" as never);
    hold();
    expect((await answer(true)).json()).toEqual(refused);
    expect((await answer(false)).json()).toEqual({ ok: true });
    await until(() => sent.mock.calls.length > 0, "the denial to reach the provider");
    expect(sent).toHaveBeenCalledTimes(1);
    expect(sent.mock.calls[0]).toEqual([expect.anything(), expect.objectContaining({ approved: false })]);
  });
});

describe("session input", () => {
  const send = (sessionId: string, clientMessageId = "c1") => post(`/api/sessions/${sessionId}/inputs`, { clientMessageId, text: "one more thing" });
  const announce = async (taskId: string) => { built.bus.publish(taskId, { kind: "state", state: { state: "RUNNING" } }); await built.sessionInputRedelivery?.(); };

  it("is not newly authorized for a session under a hold, and may still be turned off", async () => {
    await boot(); const { sessionId } = seedSession(db, { assistantId: A });
    const { CodexAdapter } = await import("@agent-plane/adapters");
    const live = { enable: vi.fn(async () => ({ available: true })), disable: vi.fn() };
    vi.spyOn(built.registry, "adapter").mockReturnValue(Object.create(CodexAdapter.prototype, { sessionInput: { value: live } }) as never);
    hold();
    expect((await post(`/api/sessions/${sessionId}/input-enablement`, { enabled: true })).json()).toEqual(refused);
    expect(live.enable).not.toHaveBeenCalled();
    expect((await post(`/api/sessions/${sessionId}/input-enablement`, { enabled: false })).statusCode).toBe(200);
    expect(live.disable).toHaveBeenCalledWith(sessionId);
    vi.mocked(built.registry.adapter).mockRestore();
  });

  it.each(races)("is neither stored nor delivered when the workspace is %s after it was sent", async (_name, change) => {
    await boot(); const { sessionId } = seedSession(db);
    between = change;
    const res = await send(sessionId);
    expect({ status: res.statusCode, body: res.json() }).toEqual({ status: 409, body: refused });
    expect(all("SELECT 1 FROM session_inputs")).toEqual([]);
    expect(input.received(sessionId)).toEqual([]);
    reopen();
    expect((await send(sessionId)).json()).toMatchObject({ state: "delivered" });
  });

  it.each(races)("stays queued when the workspace is %s after it was stored, and the same send again delivers it once", async (_name, change) => {
    await boot(); const { sessionId, taskId } = seedSession(db);
    const inputs = built.sessionInputs!; const submit = inputs.submit.bind(inputs);
    vi.spyOn(inputs, "submit").mockImplementationOnce((...args) => { const stored = submit(...args); change(); return stored; });
    const res = await send(sessionId);
    expect({ status: res.statusCode, body: res.json() }).toMatchObject({ status: 202, body: { state: "queued", reason: "admission_blocked", attempts: [] } });
    reopen(); await announce(taskId);
    expect(input.received(sessionId)).toEqual([]);
    expect((await send(sessionId)).json()).toMatchObject({ id: res.json().id, state: "delivered" });
    expect(input.received(sessionId)).toHaveLength(1);
  });

  it("queued behind a pause is not redelivered under a hold, nor by an event from before a reopen", async () => {
    await boot(); const { sessionId, taskId } = seedSession(db, { taskState: "LIMIT_PAUSED" });
    expect((await send(sessionId)).json()).toMatchObject({ state: "queued", reason: "quota_paused" });
    db.prepare("UPDATE tasks SET state = 'RUNNING' WHERE id = ?").run(taskId);
    built.bus.publish(taskId, { kind: "state", state: { state: "RUNNING" } }); cycle(); await built.sessionInputRedelivery?.();
    hold(); await announce(taskId);
    expect(input.received(sessionId)).toEqual([]);
    expect(all("SELECT state, reason FROM session_inputs")).toEqual([{ state: "queued", reason: "quota_paused" }]);
    reopen(); await announce(taskId);
    expect(input.received(sessionId)).toHaveLength(1);
  });

  it("is not retried under a hold, and may still be cancelled", async () => {
    await boot(); const { sessionId } = seedSession(db);
    input.failNext("reject");
    const failed = (await send(sessionId)).json() as { id: string };
    const waiting = seedSession(db, { taskState: "LIMIT_PAUSED" });
    const queued = (await send(waiting.sessionId)).json() as { id: string };
    const events = all("SELECT * FROM session_input_events");
    between = hold;
    const res = await post(`/api/inputs/${failed.id}/retry`);
    expect({ status: res.statusCode, body: res.json() }).toEqual({ status: 409, body: refused });
    expect(all("SELECT * FROM session_input_events")).toEqual(events);
    expect((await post(`/api/inputs/${queued.id}/cancel`)).json()).toMatchObject({ state: "rejected", reason: "cancelled_by_actor" });
    reopen();
    expect((await post(`/api/inputs/${failed.id}/retry`)).json()).toMatchObject({ state: "delivered" });
  });

  it("of unknown outcome is not sent again under a hold", async () => {
    await boot(); const { sessionId } = seedSession(db);
    input.failNext("transport-error");
    const lost = (await send(sessionId)).json() as { id: string };
    const lookup = vi.spyOn(input, "lookupReceipt");
    const inputs = built.sessionInputs!; const old = admission.capture();
    cycle();
    expect(await inputs.dispatch(lost.id, old)).toMatchObject({ state: "accepted", deliveryUnknown: true });
    expect(lookup).not.toHaveBeenCalled();
    expect(input.received(sessionId)).toEqual([]);
  });
});
