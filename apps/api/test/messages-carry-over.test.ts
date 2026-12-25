/**
 * What the person writes to an agent in the middle of a mission reaches the agent that takes the
 * mission over. Real server and Harness, fake providers.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeAdapter, FakeSessionInputAdapter } from "@agent-plane/adapters";
import { MAX_SESSION_INPUT_TEXT_BYTES } from "@agent-plane/core";
import { messagesToCarry } from "../src/modules/session-input.js";
import { bootRig, type Rig } from "./helpers/composer-cockpit.js";
import { eventually } from "./helpers/wait.js";

const HEADING = "## What the person wrote while the work was in progress";
/** Holds a fake run in RUNNING, where a message is delivered at once, until `release`. */
const HOLD = "[FAKE:BASH:hold]";

let rig: Rig | undefined;
let prompts: string[] = [];
let later = 0;
const holds: Array<() => void> = [];
afterEach(async () => {
  // Let the held run end by itself, which is quicker than stopping it.
  for (const release of holds.splice(0)) release();
  if (rig) await eventually(() => expect(rig!.db.prepare("SELECT 1 FROM runs WHERE ended_at IS NULL").all()).toEqual([]));
  await rig?.built.orchestrator.shutdown();
  await rig?.close();
  rig = undefined;
  vi.restoreAllMocks();
});

async function boot(assistants = ["fake-a", "fake-b", "fake-c"]) {
  prompts = [];
  later = 0;
  const start = FakeAdapter.prototype.start;
  vi.spyOn(FakeAdapter.prototype, "start").mockImplementation(function (this: FakeAdapter, ...args) {
    prompts.push(args[0].prompt);
    return start.apply(this, args);
  });
  vi.spyOn(FakeAdapter.prototype as unknown as { requestApproval(): Promise<boolean> }, "requestApproval")
    .mockImplementation(() => new Promise((resolve) => holds.push(() => resolve(true))));
  const cancel = FakeAdapter.prototype.cancel;
  vi.spyOn(FakeAdapter.prototype, "cancel").mockImplementation(function (this: FakeAdapter, ...args) {
    const stopped = cancel.apply(this, args);
    holds.shift()?.(); // a cancelled provider stops waiting, as the real one does
    return stopped;
  });
  const adapter = new FakeSessionInputAdapter();
  rig = await bootRig({
    enabled: false,
    now: () => new Date(Date.now() + later),
    assistants: Object.fromEntries(assistants.map((id) => [id, { provider: "fake" }])) as never,
    configure: (c) => { c.sessionInput = { ...c.sessionInput, enabled: true }; },
    serverDeps: { sessionInputAdapters: () => adapter },
  });
  return adapter;
}

const post = async (url: string, payload: object = {}) => {
  const r = await rig!.built.app.inject({ method: "POST", url, headers: rig!.auth(), payload });
  return { status: r.statusCode, body: r.json() as Record<string, unknown> };
};
const runsOf = (id: string) => rig!.db.prepare("SELECT id, session_state AS state FROM runs WHERE task_id = ? ORDER BY started_at, rowid").all(id) as Array<{ id: string; state: string }>;
const messages = () => rig!.db.prepare("SELECT session_id, client_message_id AS key, state FROM session_inputs ORDER BY rowid").all() as Array<{ session_id: string; key: string; state: string }>;
const begin = async (goal: string) => {
  const id = (await post("/api/tasks", { goal, repoPath: rig!.repo })).body.taskId as string;
  expect((await post(`/api/tasks/${id}/start`, { assistantId: "fake-a" })).status).toBe(200);
  return id;
};
const held = (id: string, run: number) => eventually(() => {
  expect(runsOf(id)[run]?.state).toBe("RUNNING");
  expect(holds).toHaveLength(1);
});
const release = () => holds.shift()!();
const say = async (id: string, run: number, key: string, text: string) => (await post(`/api/sessions/${runsOf(id)[run]!.id}/inputs`, { clientMessageId: key, text })).body;

describe("a message written in the middle of a mission", () => {
  it("reaches every agent that takes the mission over, in order, and stays with the run it was sent to", async () => {
    const adapter = await boot();
    const id = await begin(`Tidy the parser ${HOLD} [FAKE:LIMIT]`);
    await held(id, 0);
    expect(prompts[0]).not.toContain(HEADING);
    expect(await say(id, 0, "m1", "use the other file\nand keep the old name")).toMatchObject({ state: "delivered" });
    adapter.failNext("reject");
    expect(await say(id, 0, "m2", "this one was refused")).toMatchObject({ state: "rejected" });
    adapter.failNext("transport-error");
    expect(await say(id, 0, "m3", "nobody knows whether this arrived")).toMatchObject({ state: "accepted", deliveryUnknown: true });
    const first = runsOf(id)[0]!.id;
    release(); // the run hits its limit, and another agent takes over

    await held(id, 1);
    expect(prompts[1]).toContain(`${HEADING}\n`);
    expect(prompts[1]).toContain("1. use the other file\n   and keep the old name\n2. nobody knows whether this arrived\n");
    expect(prompts[1]).not.toContain("this one was refused");
    expect(messages().map((m) => m.session_id)).toEqual([first, first, first]);
    expect(adapter.received(runsOf(id)[1]!.id)).toEqual([]);

    expect(await say(id, 1, "m4", "and skip the docs")).toMatchObject({ state: "delivered" });
    const handoff = post(`/api/tasks/${id}/handoff`);
    await eventually(() => expect(prompts).toHaveLength(3));
    expect(prompts[2]).toContain("2. nobody knows whether this arrived\n3. and skip the docs\n");
    expect((await handoff).status).toBe(200);
    const md = await rig!.built.app.inject({ method: "GET", url: `/api/tasks/${id}/files/handoff.md`, headers: rig!.auth() });
    expect(md.body).toContain("3. and skip the docs\n");
  });

  it("reaches the same assistant when it takes its own mission up again after a crash", async () => {
    await boot(["fake-a"]);
    const id = await begin(`Tidy the parser ${HOLD} [FAKE:FAIL]`);
    await held(id, 0);
    await say(id, 0, "m1", "use the other file");
    release();
    await eventually(() => expect(rig!.built.tasks.get(id)!.state).toBe("WAITING_RESOURCE"));
    later = 2 * 60_000; // past the pause the plane takes after a crash
    await rig!.built.scheduler.tick();
    await held(id, 1);
    expect(prompts[1]).toContain("1. use the other file\n");
  });

  it("is hidden where it holds a secret, as the request itself is", async () => {
    await boot();
    const id = await begin(`Tidy the parser ${HOLD} [FAKE:LIMIT]`);
    await held(id, 0);
    await say(id, 0, "m1", "sign in with password=FAKE-pw-not-real-1");
    release();
    await held(id, 1);
    expect(prompts[1]).toContain("1. sign in with password=[REDACTED]");
    expect(rig!.db.prepare("SELECT envelope FROM handoff_envelopes").all().map((r) => JSON.stringify(r)).join()).not.toContain("FAKE-pw-not-real-1");
  });
});

describe("which messages are carried", () => {
  it("leaves out those of a candidate that was not picked, and those of the request being rendered", async () => {
    await boot();
    const id = await begin(`Tidy the parser ${HOLD}`);
    await held(id, 0);
    await say(id, 0, "m1", "use the other file");
    const run = runsOf(id)[0]!.id;
    const request = (rig!.db.prepare("SELECT execution_request_id AS r FROM runs WHERE id = ?").get(run) as { r: string }).r;
    expect(messagesToCarry(rig!.db, id)).toEqual(["use the other file"]);
    expect(messagesToCarry(rig!.db, id, request)).toEqual([]);
    rig!.db.prepare("UPDATE runs SET branch = 'task/x-fake-a' WHERE id = ?").run(run);
    expect(messagesToCarry(rig!.db, id)).toEqual([]);
    rig!.db.prepare("UPDATE runs SET outcome = 'winner' WHERE id = ?").run(run);
    expect(messagesToCarry(rig!.db, id)).toEqual(["use the other file"]);
  });

  it("keeps the newest ones when they are too long together", async () => {
    await boot();
    const id = await begin(`Tidy the parser ${HOLD}`);
    await held(id, 0);
    for (const n of ["1", "2", "3"]) await say(id, 0, `m${n}`, n.repeat(MAX_SESSION_INPUT_TEXT_BYTES));
    expect(messagesToCarry(rig!.db, id).map((t) => t[0])).toEqual(["2", "3"]);
  });
});
