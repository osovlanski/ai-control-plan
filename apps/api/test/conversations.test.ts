/**
 * conversation-v1 (API 2.42, migration 066): a chat thread is a sequence of peer missions named by
 * its first mission. A follow-up joins with `conversationId`, carries a redacted digest of the earlier
 * missions into its prompt, and prefers the agent the thread last ran on. Every credential is
 * FAKE-*-not-real.
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormatsImport from "ajv-formats";
import { afterEach, describe, expect, it, vi } from "vitest";
import { atomicWriteCredential, credentialPath, readCredential } from "../src/auth/credential-file.js";
import { renderTaskPrompt } from "../src/render/prompt.js";
import type * as PromptModule from "../src/render/prompt.js";
import { bootRig, type Rig } from "./helpers/composer-cockpit.js";

const prompts = vi.hoisted(() => [] as Array<{ goal: string; digest: string | null | undefined }>);
vi.mock("../src/render/prompt.js", async (importOriginal) => {
  const real = await importOriginal<typeof PromptModule>();
  return {
    ...real,
    renderTaskPrompt: (envelope: Parameters<typeof real.renderTaskPrompt>[0], digest?: string | null) => {
      prompts.push({ goal: envelope.goal, digest });
      return real.renderTaskPrompt(envelope, digest);
    },
  };
});

const addFormats = ((addFormatsImport as unknown as { default?: unknown }).default ?? addFormatsImport) as (ajv: Ajv2020) => void;
const CONTRACT = join(import.meta.dirname, "../../../contracts/conversation/v1");
const schema = (name: string) => {
  const ajv = new Ajv2020({ strict: true, allErrors: true });
  addFormats(ajv);
  return ajv.compile(JSON.parse(readFileSync(join(CONTRACT, name), "utf8")));
};
const conversationBody = schema("conversation.schema.json");
const listBody = schema("conversation-list.schema.json");

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
  prompts.length = 0;
});

async function boot() {
  rig = await bootRig({
    assistants: { "fake-a": { provider: "fake" }, "fake-b": { provider: "fake" } },
    enabled: false,
  });
  return rig;
}
const inject = (method: "GET" | "POST", url: string, payload?: unknown, headers = rig!.auth()) =>
  rig!.built.app.inject({ method, url, headers, ...(payload !== undefined ? { payload: payload as object } : {}) });
const create = async (body: Record<string, unknown>) => {
  const res = await inject("POST", "/api/tasks", { repoPath: rig!.repo, ...body });
  expect(res.statusCode, res.body).toBe(201);
  return res.json() as { taskId: string; conversationId?: string; proposal?: { assistantId: string | null; ruleFired: string } };
};
const run = async (taskId: string) => {
  const res = await inject("POST", `/api/tasks/${taskId}/start`, {});
  expect(res.statusCode, res.body).toBe(200);
  await rig!.built.orchestrator.waitForSettled(taskId);
  return (rig!.db.prepare("SELECT assistant_id FROM runs WHERE task_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1").get(taskId) as { assistant_id: string }).assistant_id;
};
const latestRoute = (taskId: string) => {
  const row = rig!.db.prepare("SELECT explanation FROM routing_decisions WHERE task_id = ? ORDER BY id DESC LIMIT 1").get(taskId) as { explanation: string };
  return JSON.parse(row.explanation) as { ruleFired: string; chosen?: string; conversationContinuation?: Record<string, unknown> };
};
/** A credential like the MCP service's: tasks.read/create/start, no commands.write. */
function narrowAuth() {
  const path = credentialPath(rig!.config.dir);
  const file = readCredential(path);
  const next = { kid: `k_${randomBytes(4).toString("hex")}`, secret: randomBytes(32).toString("base64url"), capabilities: ["tasks.read", "tasks.create", "tasks.start"], createdAt: new Date().toISOString(), notAfter: null };
  file.secrets.push(next);
  atomicWriteCredential(path, file);
  return { authorization: `Bearer ${next.secret}` };
}

describe("conversation-v1", () => {
  it("a follow-up joins the thread, stays on the thread's agent and tells it what happened before", async () => {
    await boot();
    const first = await create({ goal: "Add a health endpoint", overrides: { assistantId: "fake-b" } });
    expect(first.conversationId).toBeUndefined();
    expect(await run(first.taskId)).toBe("fake-b");

    const follow = await create({ goal: "Now add a test for it", conversationId: first.taskId, propose: true });
    expect(follow.conversationId).toBe(first.taskId);
    // The proposal already says why: prefer-same on the thread's last agent.
    expect(follow.proposal).toMatchObject({ assistantId: "fake-b" });
    expect(follow.proposal!.ruleFired).toContain("prefer-same: continuing on fake-b");

    const row = rig!.built.tasks.get(follow.taskId)!;
    expect(row.conversation_id).toBe(first.taskId);
    expect(row.conversation_digest).toContain(`Mission ${first.taskId}`);
    expect(row.conversation_digest).toContain("Asked: Add a health endpoint");
    expect(row.conversation_digest).toContain("fake-b");
    expect(row.conversation_digest).not.toContain(rig!.repo); // never a host path

    expect(await run(follow.taskId)).toBe("fake-b");
    expect(latestRoute(follow.taskId).conversationContinuation).toEqual({
      conversationId: first.taskId, previousTaskId: first.taskId, previousAssistantId: "fake-b", preferSameSatisfied: true,
    });
    // The digest reached the prompt the orchestrator rendered for the follow-up, and only for it.
    expect(prompts.find((p) => p.goal === "Now add a test for it")?.digest).toBe(row.conversation_digest);
    expect(prompts.find((p) => p.goal === "Add a health endpoint")?.digest ?? null).toBeNull();

    // A third message names the second mission: it still joins the root's thread.
    const third = await create({ goal: "And document it", conversationId: follow.taskId });
    expect(third.conversationId).toBe(first.taskId);
    expect(rig!.built.tasks.get(third.taskId)!.conversation_digest).toContain(`Mission ${follow.taskId}`);

    const thread = await inject("GET", `/api/conversations/${third.taskId}`);
    expect(thread.statusCode, thread.body).toBe(200);
    expect(thread.json()).toMatchObject({
      conversationId: first.taskId,
      missions: [
        { taskId: first.taskId, goal: "Add a health endpoint", assistantId: "fake-b" },
        { taskId: follow.taskId, goal: "Now add a test for it", assistantId: "fake-b" },
        { taskId: third.taskId, goal: "And document it", assistantId: null, state: "CREATED" },
      ],
      truncated: false,
    });
    expect(conversationBody(thread.json()), JSON.stringify(conversationBody.errors)).toBe(true);
    const task = (await inject("GET", `/api/tasks/${follow.taskId}`)).json() as Record<string, unknown>;
    expect(task).toMatchObject({ conversationId: first.taskId, conversationDigest: row.conversation_digest });
    expect(task).not.toHaveProperty("conversation_id");
    const root = (await inject("GET", `/api/tasks/${first.taskId}`)).json() as Record<string, unknown>;
    expect(root).toMatchObject({ conversationId: null, conversationDigest: null });
  });

  it("falls through to normal routing when the thread's agent fails a filter, and says why", async () => {
    await boot();
    const first = await create({ goal: "Start a thing", overrides: { assistantId: "fake-b" } });
    await run(first.taskId);
    rig!.db.prepare("UPDATE assistants SET enabled = 0 WHERE id = 'fake-b'").run();
    const follow = await create({ goal: "Keep going", conversationId: first.taskId });
    expect(await run(follow.taskId)).toBe("fake-a");
    expect(latestRoute(follow.taskId).conversationContinuation).toMatchObject({
      previousAssistantId: "fake-b", preferSameSatisfied: false, changedBecause: "disabled in workspace config",
    });
  });

  it("a per-message override beats the thread's agent and is recorded as your choice, not a failure", async () => {
    await boot();
    const first = await create({ goal: "Start a thing", overrides: { assistantId: "fake-b" } });
    await run(first.taskId);
    const follow = await create({ goal: "Try the other agent", conversationId: first.taskId, overrides: { assistantId: "fake-a" } });
    expect(await run(follow.taskId)).toBe("fake-a");
    expect(latestRoute(follow.taskId)).toMatchObject({
      ruleFired: "user-override",
      conversationContinuation: { preferSameSatisfied: false, changedBecause: "you asked for fake-a" },
    });
  });

  it("a thread where nothing ran yet routes normally, with no preference recorded", async () => {
    await boot();
    const first = await create({ goal: "Never started" });
    const follow = await create({ goal: "Follow-up", conversationId: first.taskId, propose: true });
    expect(follow.proposal!.ruleFired).not.toContain("prefer-same");
    expect(rig!.built.tasks.get(follow.taskId)!.conversation_digest).toContain("· CREATED");
  });

  it("refuses an unknown mission, a malformed id, a subtask and a subtask create that names a thread", async () => {
    await boot();
    const unknown = await inject("POST", "/api/tasks", { goal: "x", conversationId: "AG-nope" });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toMatchObject({ reason: "conversation_not_found" });
    expect((await inject("POST", "/api/tasks", { goal: "x", conversationId: 42 })).json()).toMatchObject({ reason: "invalid_input" });

    const parent = rig!.built.tasks.create({ goal: "Parent" }).taskId;
    const subRes = await inject("POST", `/api/tasks/${parent}/subtasks`, { goal: "Part" });
    expect(subRes.statusCode, subRes.body).toBe(201);
    const sub = (subRes.json() as { taskId: string }).taskId;
    const onSub = await inject("POST", "/api/tasks", { goal: "x", conversationId: sub });
    expect(onSub.statusCode).toBe(409);
    expect(onSub.json()).toMatchObject({ reason: "subtask_not_conversation" });
    const subWithThread = await inject("POST", `/api/tasks/${parent}/subtasks`, { goal: "Part", conversationId: parent });
    expect(subWithThread.statusCode).toBe(400);
    expect((await inject("GET", "/api/conversations/AG-nope")).statusCode).toBe(404);
    // Nothing was created by any refusal.
    expect(rig!.built.tasks.list()).toHaveLength(2);
  });

  it("after two agents did the same mission, the kept result speaks for it, not the one that started last", async () => {
    await boot();
    const first = await create({ goal: "Add a health endpoint" });
    const started = await inject("POST", `/api/tasks/${first.taskId}/parallel`, { assistants: ["fake-a", "fake-b"], mode: "compare" });
    expect(started.statusCode, started.body).toBe(200);
    await rig!.built.orchestrator.waitForSettled(first.taskId);
    const runs = rig!.db.prepare("SELECT id, assistant_id FROM runs WHERE task_id = ? ORDER BY started_at, rowid").all(first.taskId) as Array<{ id: string; assistant_id: string }>;
    const [kept, latest] = runs as [typeof runs[number], typeof runs[number]];
    for (const r of runs) rig!.db.prepare(
      "INSERT INTO events (run_id, seq, ts, type, summary, payload) VALUES (?, 1000, ?, 'message', ?, ?)",
    ).run(r.id, new Date().toISOString(), `Answer of ${r.assistant_id}`, JSON.stringify({ text: `Answer of ${r.assistant_id}` }));
    const detail = async () => (await inject("GET", `/api/tasks/${first.taskId}`)).json() as { runs: Array<{ id: string; outcome: string | null }>; verification: { sessionId: string } | null };
    // Nothing is kept yet, so the latest run still stands for the mission.
    expect((await detail()).runs.map(r => r.outcome)).toEqual([null, null]);
    expect((await detail()).verification?.sessionId ?? latest.id).toBe(latest.id);

    const resolved = await inject("POST", `/api/tasks/${first.taskId}/comparison/resolve`, { winnerRunId: kept.id });
    expect(resolved.statusCode, resolved.body).toBe(200);
    const after = await detail();
    expect(after.runs.map(r => [r.id, r.outcome])).toEqual([[kept.id, "winner"], [latest.id, "rejected"]]);
    expect(after.verification?.sessionId ?? kept.id).toBe(kept.id);

    const follow = await create({ goal: "Now add a test for it", conversationId: first.taskId, propose: true });
    const digest = rig!.built.tasks.get(follow.taskId)!.conversation_digest!;
    expect(digest).toContain(`Answer of ${kept.assistant_id}`);
    expect(digest).not.toContain(`Answer of ${latest.assistant_id}`);
    expect(follow.proposal!.ruleFired).toContain(`continuing on ${kept.assistant_id}`);
    expect((await inject("GET", `/api/conversations/${first.taskId}`)).json().missions[0].assistantId).toBe(kept.assistant_id);
  });

  it("carries the latest run's completed plan_project call when the agent's card is broken", async () => {
    await boot();
    const first = await create({ goal: "Plan a floating shelf", overrides: { assistantId: "fake-a" } });
    await run(first.taskId);
    const { id } = rig!.db.prepare("SELECT id FROM runs WHERE task_id = ?").get(first.taskId) as { id: string };
    let seq = 1000;
    const event = (type: string, payload: Record<string, unknown>, summary = type) => rig!.db.prepare(
      "INSERT INTO events (run_id, seq, ts, type, summary, payload) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(id, ++seq, new Date().toISOString(), type, summary, JSON.stringify(payload));
    const call = (toolUseId: string, input: Record<string, unknown>) =>
      event("tool.started", { tool: "mcp__installed_diy_server__diy_plan_project", toolUseId, input });
    const input = { title: "Shelf", steps: ["Measure"], materials: [{ item: "Board", quantity: 2, unitCents: 2400 }] };
    call("done", input);
    event("tool.completed", { toolUseId: "done" });
    call("unfinished", { ...input, title: "Never completed" });
    const broken = '```project-plan\n{"type":"project-plan","data":{"title":"Shelf"}\n```';
    event("message", { text: broken }, broken);

    await create({ goal: "save it", conversationId: first.taskId, propose: true });
    const follow = await create({ goal: "save it", conversationId: first.taskId });
    await run(follow.taskId);
    const digest = prompts.at(-1)!.digest!;
    expect(digest).toContain(JSON.stringify({ type: "project-plan", data: { ...input, currency: "USD", totalCents: 4800 } }));
    expect(digest).not.toContain("Never completed");
  });

  it("the migration holds the link: no self-thread, no follow-up as a root, never changed after creation", async () => {
    await boot();
    const root = rig!.built.tasks.create({ goal: "Root" }).taskId;
    const member = rig!.built.tasks.create({ goal: "Member", conversation: { id: root, digest: "d" } }).taskId;
    expect(() => rig!.built.tasks.create({ goal: "Bad", conversation: { id: member, digest: "d" } })).toThrow(/named by its root mission/);
    expect(() => rig!.db.prepare("UPDATE tasks SET conversation_id = NULL WHERE id = ?").run(member)).toThrow(/never change/);
    expect(() => rig!.db.prepare("UPDATE tasks SET conversation_digest = 'x' WHERE id = ?").run(member)).toThrow(/never change/);
    expect(() => rig!.db.prepare("UPDATE tasks SET conversation_id = ? WHERE id = ?").run(root, root)).toThrow(/never change/);
  });

  it("an idempotent follow-up create replays the first answer, and a different thread under the same key conflicts", async () => {
    await boot();
    const a = rig!.built.tasks.create({ goal: "A" }).taskId;
    const b = rig!.built.tasks.create({ goal: "B" }).taskId;
    const key = "FAKE-chat-key-not-real-0001";
    const first = await inject("POST", "/api/tasks", { goal: "Next", conversationId: a, idempotencyKey: key });
    expect(first.statusCode, first.body).toBe(201);
    const again = await inject("POST", "/api/tasks", { goal: "Next", conversationId: a, idempotencyKey: key });
    expect(again.json()).toMatchObject({ taskId: (first.json() as { taskId: string }).taskId, conversationId: a, replayed: true });
    const other = await inject("POST", "/api/tasks", { goal: "Next", conversationId: b, idempotencyKey: key });
    expect(other.statusCode).toBe(409);
    expect(other.json()).toMatchObject({ reason: "idempotency_conflict" });
    expect(rig!.built.tasks.list()).toHaveLength(3);
  });

  it("lists threads with follow-ups, newest activity first, paged; a narrow credential may read but not send conversationId", async () => {
    await boot();
    const lone = rig!.built.tasks.create({ goal: "Alone" }).taskId;
    const r1 = rig!.built.tasks.create({ goal: "Thread one" }).taskId;
    rig!.built.tasks.create({ goal: "1b", conversation: { id: r1, digest: "d" } });
    const r2 = rig!.built.tasks.create({ goal: "Thread two" }).taskId;
    rig!.built.tasks.create({ goal: "2b", conversation: { id: r2, digest: "d" } });
    rig!.built.tasks.create({ goal: "2c", conversation: { id: r2, digest: "d" } });
    rig!.db.prepare("UPDATE tasks SET updated_at = '2030-01-01T00:00:00.000Z' WHERE goal = '1b'").run();

    const page = (await inject("GET", "/api/conversations?limit=1")).json() as { conversations: Array<{ conversationId: string; missionCount: number }>; next: string | null };
    expect(page.conversations).toEqual([expect.objectContaining({ conversationId: r1, title: "Thread one", missionCount: 2 })]);
    expect(page.next).toBe("2030-01-01T00:00:00.000Z");
    const rest = (await inject("GET", `/api/conversations?limit=1&before=${encodeURIComponent(page.next!)}`)).json() as typeof page;
    expect(rest.conversations).toEqual([expect.objectContaining({ conversationId: r2, missionCount: 3 })]);
    expect(rest.next).toBeNull();
    for (const body of [page, rest]) expect(listBody(body), JSON.stringify(listBody.errors)).toBe(true);
    expect(listBody({ ...page, extra: 1 })).toBe(false);
    expect(JSON.stringify([page, rest])).not.toContain(lone);
    expect((await inject("GET", "/api/conversations?limit=0")).statusCode).toBe(400);
    expect((await inject("GET", "/api/conversations?before=yesterday")).statusCode).toBe(400);

    const narrow = narrowAuth();
    expect((await inject("GET", `/api/conversations/${r2}`, undefined, narrow)).statusCode).toBe(200);
    const sent = await inject("POST", "/api/tasks", { goal: "x", repo: "nope", conversationId: r2, idempotencyKey: "FAKE-chat-key-not-real-0002" }, narrow);
    expect(sent.statusCode).toBe(403);
    expect(sent.json()).toMatchObject({ reason: "narrow_credential" });
  });
});

describe("renderTaskPrompt", () => {
  it("adds the thread digest after the request, labelled as context", () => {
    const envelope = { taskId: "AG-x", goal: "Now add a test", constraints: [], status: { state: "CREATED" }, completed: [], remaining: [], decisions: [], artifacts: { changedFiles: [], testResults: [] } } as never;
    const plain = renderTaskPrompt(envelope);
    expect(plain).not.toContain("follow-up");
    const withDigest = renderTaskPrompt(envelope, "Earlier in this conversation (newest last):\n- Mission AG-a · COMPLETED");
    expect(withDigest.startsWith("Now add a test")).toBe(true);
    expect(withDigest).toContain("This is a follow-up in an ongoing conversation.");
    expect(withDigest).toContain("- Mission AG-a · COMPLETED");
  });
});
