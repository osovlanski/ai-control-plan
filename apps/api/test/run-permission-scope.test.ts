/**
 * Integration acceptance, Phase B: "always" and an agent's question across everything that ends or
 * replaces a run. `approval-reply.test.ts` covers one run that completes; here it is another live
 * mission, a cancel, a failure, a failover, a crash with a restart, and a caller without the right.
 * Real server and Harness, fake providers, no paid call.
 */
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { atomicWriteCredential, credentialPath, readCredential } from "../src/auth/credential-file.js";
import { bootRig, type Rig } from "./helpers/composer-cockpit.js";
import { eventually } from "./helpers/wait.js";

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.built.orchestrator.shutdown();
  await rig?.close();
  rig = undefined;
});

const TEST = "[FAKE:BASH:npm test]";
const BUILD = "[FAKE:BASH:npm run build]";

async function boot(assistants: string[] = ["fake-a"]) {
  rig = await bootRig({
    enabled: false,
    assistants: Object.fromEntries(assistants.map((id) => [id, { provider: "fake" }])) as never,
    configure: (config) => { config.policy.approvalMode = "prompt-on-escalation"; },
  });
}
const post = (url: string, payload: object, headers: Record<string, string> = rig!.auth()) => rig!.built.app.inject({ method: "POST", url, headers, payload });
async function start(goal: string, assistantId = "fake-a") {
  const id = (await post("/api/tasks", { goal, repoPath: rig!.repo })).json().taskId as string;
  const res = await post(`/api/tasks/${id}/start`, { assistantId });
  expect(res.statusCode, res.body).toBeLessThan(300);
  return id;
}
interface Ask { sessionId: string; requestId: string; command: string | undefined; tool: string }
/** Every approval a person was asked for, oldest first, with the call it was about. */
const asks = (taskId: string) => (rig!.db.prepare(
  `SELECT a.session_id AS sessionId, a.provider_request_id AS requestId, a.state, json_extract(e.payload, '$.input.command') AS command, json_extract(e.payload, '$.tool') AS tool
     FROM approvals a JOIN runs r ON r.id = a.session_id
     JOIN events e ON e.run_id = a.session_id AND e.type = 'approval.requested' AND json_extract(e.payload, '$.requestId') = a.provider_request_id
    WHERE r.task_id = ? ORDER BY r.started_at, r.rowid, e.seq`,
).all(taskId) as Array<Ask & { state: string }>);
/** Waits until the task waits on this command, in a session other than `not`. */
async function waitsOn(taskId: string, command: string | null, not?: string): Promise<Ask> {
  let found: Ask | undefined;
  await eventually(() => {
    found = asks(taskId).find((a) => a.state === "pending" && a.command === command && a.sessionId !== not);
    expect(found, JSON.stringify(asks(taskId))).toBeDefined();
  });
  return found!;
}
const answer = (taskId: string, requestId: string, more: object = {}) => post(`/api/tasks/${taskId}/input`, { kind: "approval", requestId, approved: true, ...more });
const always = async (taskId: string, ask: Ask) => expect((await answer(taskId, ask.requestId, { remember: true })).statusCode).toBe(200);
/** Calls the plane approved by itself, by session. */
const silent = (sessionId: string) => (rig!.db.prepare("SELECT count(*) AS n FROM events WHERE run_id = ? AND json_extract(payload, '$.note') = 'approval_remembered'").get(sessionId) as { n: number }).n;
const stateOf = (taskId: string) => rig!.built.tasks.get(taskId)!.state;
const listedAsAlways = async (sessionId: string) => ((await rig!.built.app.inject({ url: `/api/sessions/${sessionId}`, headers: rig!.auth() })).json().approvals as Array<{ remembered: boolean }>).some((a) => a.remembered);

/** A kill -9 while the task waits on an approval, then a boot: the crash model of `restart-after-crash.test.ts`. */
async function crash(taskId: string, sessionId: string) {
  const { db, built } = rig!;
  const rows = [["runs", sessionId], ["tasks", taskId]].map(([table, id]) => [table, id, db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id)] as const);
  const approvals = db.prepare("SELECT * FROM approvals WHERE session_id = ?").all(sessionId);
  await built.orchestrator.shutdown();
  db.prepare("DELETE FROM execution_results WHERE session_id = ?").run(sessionId);
  db.prepare("DELETE FROM checkpoints WHERE task_id = ?").run(taskId);
  for (const [table, id, row] of [...rows, ...approvals.map((a) => ["approvals", (a as { id: string }).id, a] as const)]) {
    const columns = Object.keys(row as object);
    db.prepare(`UPDATE ${table} SET ${columns.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`).run(...Object.values(row as object), id);
  }
  await built.orchestrator.reconcileOnBoot();
  expect(stateOf(taskId)).toBe("WAITING_INPUT");
}

describe("\"always\" belongs to one run", () => {
  it("does not reach another mission that runs at the same time", async () => {
    await boot(["fake-a", "fake-b"]);
    const [a, b] = await Promise.all([start(`one ${TEST} ${TEST} ${BUILD}`), start(`two ${TEST} ${TEST}`, "fake-b")]);
    const [askA, askB] = [await waitsOn(a, "npm test"), await waitsOn(b, "npm test")];
    await always(a, askA);
    const buildA = await waitsOn(a, "npm run build");
    expect(silent(askA.sessionId)).toBe(1);
    // B still waits on its own first ask, and gets a second one for the very same command.
    expect(asks(b).map((x) => x.state)).toEqual(["pending"]);
    expect((await answer(b, askB.requestId)).statusCode).toBe(200);
    await eventually(() => expect(asks(b)).toHaveLength(2));
    expect(silent(askB.sessionId)).toBe(0);
    await answer(b, asks(b)[1]!.requestId);
    await answer(a, buildA.requestId);
    await eventually(() => expect([stateOf(a), stateOf(b)]).toEqual(["COMPLETED", "COMPLETED"]));
  });

  it.each([["a used-up limit", "[FAKE:LIMIT]"], ["a failed run", "[FAKE:FAIL]"]])("ends when %s hands the same mission to another agent", async (_name, marker) => {
    await boot(["fake-a", "fake-b"]);
    const id = await start(`${TEST} ${TEST} ${marker}`);
    const first = await waitsOn(id, "npm test");
    await always(id, first);
    const next = await waitsOn(id, "npm test", first.sessionId);
    expect(silent(first.sessionId)).toBe(1);
    expect(silent(next.sessionId)).toBe(0);
    expect(await listedAsAlways(first.sessionId)).toBe(false);
    await post(`/api/tasks/${id}/cancel`, {});
  });

  it("ends with a cancel, also when the answer and the cancel arrive together", async () => {
    await boot();
    const id = await start(`${TEST} ${BUILD} ${TEST}`);
    const first = await waitsOn(id, "npm test");
    await always(id, first);
    const build = await waitsOn(id, "npm run build");
    await Promise.all([post(`/api/tasks/${id}/cancel`, {}), answer(id, build.requestId, { remember: true })]);
    await eventually(() => expect(stateOf(id)).toBe("CANCELLED"));
    // The task reads CANCELLED a moment before its run is closed.
    await eventually(async () => expect(await listedAsAlways(first.sessionId)).toBe(false));
    expect(silent(first.sessionId)).toBeLessThanOrEqual(1);
    expect((await answer(id, first.requestId, { remember: true })).statusCode).toBe(409);
    const next = await start(TEST);
    expect((await waitsOn(next, "npm test")).sessionId).not.toBe(first.sessionId);
    await post(`/api/tasks/${next}/cancel`, {});
  });

  it("does not come back after the plane was killed and the mission restarted", async () => {
    await boot();
    const id = await start(`${TEST} ${BUILD}`);
    const first = await waitsOn(id, "npm test");
    await always(id, first);
    const build = await waitsOn(id, "npm run build");
    await crash(id, first.sessionId);
    // Nobody is there to hear an answer to the dead run, so none is taken and none is stored.
    expect((await answer(id, build.requestId, { remember: true })).statusCode).toBe(409);
    expect((await post(`/api/tasks/${id}/restart`, {})).statusCode).toBe(200);
    const again = await waitsOn(id, "npm test", first.sessionId);
    expect(silent(again.sessionId)).toBe(0);
    await answer(id, again.requestId);
    await answer(id, (await waitsOn(id, "npm run build", first.sessionId)).requestId);
    await eventually(() => expect(stateOf(id)).toBe("COMPLETED"));
  });
});

describe("a question across a crash", () => {
  it("is asked again by the restarted run, and the answer reaches that run only", async () => {
    await boot();
    const id = await start("ask me [FAKE:QUESTION]");
    const first = await waitsOn(id, null);
    await crash(id, first.sessionId);
    const answers = ["Headroom helper", "Unit tests"];
    expect((await answer(id, first.requestId, { answers })).statusCode).toBe(409);
    expect((await post(`/api/tasks/${id}/restart`, {})).statusCode).toBe(200);
    const again = await waitsOn(id, null, first.sessionId);
    expect((await answer(id, again.requestId, { answers })).statusCode).toBe(200);
    await eventually(() => expect(stateOf(id)).toBe("COMPLETED"));
    const heard = rig!.db.prepare("SELECT e.run_id AS run FROM events e JOIN runs r ON r.id = e.run_id WHERE r.task_id = ? AND e.summary = ?").all(id, `Your answers: ${answers.join(" | ")}`);
    expect(heard).toEqual([{ run: again.sessionId }]);
  });
});

describe("who may answer", () => {
  it("a caller that may only read can't approve, answer, allow always or take it back", async () => {
    await boot();
    const path = credentialPath(rig!.config.dir);
    const file = readCredential(path);
    const secret = randomBytes(32).toString("base64url");
    file.secrets.push({ kid: "k_reader", secret, capabilities: ["tasks.read", "events.read", "events.stream"], createdAt: new Date().toISOString(), notAfter: null });
    atomicWriteCredential(path, file);
    const reader = { authorization: `Bearer ${secret}` };
    const id = await start(`${TEST} ${BUILD}`);
    const { requestId } = await waitsOn(id, "npm test");
    expect((await rig!.built.app.inject({ url: `/api/tasks/${id}`, headers: reader })).statusCode).toBe(200);
    const bodies = [{ approved: true }, { approved: false }, { approved: true, remember: true }, { approved: true, answers: ["x"] }].map((b) => ({ kind: "approval", requestId, ...b }));
    for (const body of [...bodies, { kind: "approval.forget", requestId }]) {
      expect((await post(`/api/tasks/${id}/input`, body, reader)).statusCode, JSON.stringify(body)).toBe(403);
      expect((await post(`/api/tasks/${id}/input`, body, {})).statusCode, JSON.stringify(body)).toBe(401);
    }
    expect(asks(id).map((a) => a.state)).toEqual(["pending"]);
    await post(`/api/tasks/${id}/cancel`, {});
  });
});

describe("the same answer twice", () => {
  it("is one answer without the plane's short memory of requests, and another one is refused", async () => {
    await boot();
    const id = await start(`${TEST} ${BUILD}`);
    const first = await waitsOn(id, "npm test");
    await always(id, first);
    await waitsOn(id, "npm run build");
    await always(id, first); // no Idempotency-Key: what a repeat looks like after the plane restarted
    expect((await answer(id, first.requestId)).statusCode).toBe(409); // "once" after "always"
    expect((await answer(id, first.requestId, { approved: false })).statusCode).toBe(409);
    expect(asks(id).map((a) => a.state)).toEqual(["delivered", "pending"]);
    await post(`/api/tasks/${id}/cancel`, {});
  });
});
