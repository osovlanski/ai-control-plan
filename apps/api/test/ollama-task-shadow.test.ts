import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as immediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { ensureCredential } from "../src/auth/credential-file.js";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db/index.js";
import { OLLAMA_SHADOW_MODEL_DIGEST, OLLAMA_SHADOW_PROMPT } from "../src/modules/ollama-task-shadow.js";
import { buildServer } from "../src/server.js";
import { eventually } from "./helpers/wait.js";

const promptHash = "c8e265a1429681996d340fa3c1c743fff2843b41da2fc6d6544e4728fdd42d79";
const origin = "http://127.0.0.1:11434";
const eligible = "כתוב סקריפט שממיין קבצים לפי תאריך";
const live = process.env.AOS_OLLAMA_LIVE_SMOKE === "1";
const cleanup: (() => Promise<void>)[] = [];

afterEach(async () => {
  try { for (const close of cleanup.splice(0)) await close(); }
  finally {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  }
});

async function boot(enabled: boolean) {
  vi.stubEnv("AOS_OLLAMA_TASK_SHADOW", enabled ? "1" : undefined);
  vi.stubEnv("AOS_GEMINI_TASK_SHADOW", undefined);
  const root = mkdtempSync(join(tmpdir(), "ollama-task-shadow-"));
  const config = loadConfig({ AGENT_PLANE_HOME: root, AGENT_PLANE_WORKSPACE: "shadow-test" });
  config.assistants = { "fake-a": { provider: "fake" } };
  if (config.scheduler) config.scheduler.enabled = false;
  const db = openDb(config.dbPath);
  const built = buildServer({ config, db });
  cleanup.push(async () => {
    try { await built.app.close(); }
    finally { db.close(); rmSync(root, { recursive: true, force: true }); }
  });
  built.holdBoot();
  built.registry.init();
  await built.registry.syncAll();
  await built.app.ready();
  const headers = { authorization: `Bearer ${ensureCredential(config.dir).secrets[0]!.secret}` };
  return { ...built, headers, log: vi.spyOn(built.app.log, "info") };
}

async function create(rig: Awaited<ReturnType<typeof boot>>, goal: string) {
  const response = await rig.app.inject({
    method: "POST", url: "/api/tasks", headers: rig.headers, payload: { goal, propose: true },
  });
  expect(response.statusCode).toBe(201);
  const { taskId, proposal } = response.json<{ taskId: string; proposal: { assistantId: string } }>();
  expect(rig.tasks.get(taskId)?.state).toBe("CREATED");
  return { taskId, proposal };
}

async function route(rig: Awaited<ReturnType<typeof boot>>, taskId: string) {
  const response = await rig.app.inject({ method: "POST", url: `/api/tasks/${taskId}/route`, headers: rig.headers });
  expect(response.statusCode).toBe(200);
  return response.json<unknown>();
}

function tags(digest = OLLAMA_SHADOW_MODEL_DIGEST) {
  return Response.json({ models: [{ name: "qwen3:8b", digest }] });
}

function reply(content: string) {
  return Response.json({ message: { content } });
}

function observe(rig: Awaited<ReturnType<typeof boot>>, taskId: string, fields: object) {
  return eventually(() => expect(rig.log).toHaveBeenCalledWith(expect.objectContaining({
    event: "ollama_task_shadow", taskId, baselineKind: "general", model: "qwen3:8b",
    modelDigest: OLLAMA_SHADOW_MODEL_DIGEST, promptHash, elapsedMs: expect.any(Number), ...fields,
  })));
}

it("preserves task creation and routing with the default and with a delayed, disagreeing observation", async () => {
  const disabled = await boot(false);
  const enabled = await boot(true);
  let finishChat!: (response: Response) => void;
  const pendingChat = new Promise<Response>(resolve => { finishChat = resolve; });
  const transport = vi.fn<typeof fetch>((url) => url === origin + "/api/tags" ? Promise.resolve(tags()) : pendingChat);
  vi.stubGlobal("fetch", transport);
  const goal = `  ${eligible}; password=FAKE-shadow-sentinel-not-real  `;
  const before = await create(disabled, goal);
  const beforeRoute = await route(disabled, before.taskId);
  await immediate();
  expect(transport).not.toHaveBeenCalled();

  const after = await create(enabled, goal);
  expect(after.proposal).toEqual(before.proposal);
  expect(after.proposal.assistantId).toBe("fake-a");
  await eventually(() => expect(transport).toHaveBeenCalledTimes(2));
  expect(enabled.log).not.toHaveBeenCalledWith(expect.objectContaining({ event: "ollama_task_shadow", taskId: after.taskId }));
  expect(await route(enabled, after.taskId)).toEqual(beforeRoute);

  const blockedByConcurrency = await create(enabled, eligible);
  await observe(enabled, blockedByConcurrency.taskId, { outcome: "busy", suggestedKind: null, agreement: null });
  expect(transport.mock.calls.map(([url]) => url)).toEqual([origin + "/api/tags", origin + "/api/chat"]);
  const body = JSON.parse(String(transport.mock.calls[1]?.[1]?.body)) as {
    model: string; messages: { content: string }[];
  };
  expect(body.model).toBe("qwen3:8b");
  expect(body.messages[0]?.content).toBe(OLLAMA_SHADOW_PROMPT);
  expect(createHash("sha256").update(body.messages[0]!.content).digest("hex")).toBe(promptHash);
  expect(body.messages[1]?.content).toBe(enabled.tasks.get(after.taskId)?.goal);
  expect(body.messages[1]?.content).toContain("[REDACTED]");
  expect(body.messages[1]?.content).not.toContain("FAKE-shadow-sentinel-not-real");
  finishChat(reply('{"kind":"coding","requires_approval":true}'));
  await observe(enabled, after.taskId, { outcome: "suggestion", suggestedKind: "coding", agreement: false });
  expect(transport).toHaveBeenCalledTimes(3);
  const telemetry = enabled.log.mock.calls.find(([value]) => typeof value === "object" && value !== null
    && "event" in value && value.event === "ollama_task_shadow" && "taskId" in value && value.taskId === after.taskId)?.[0];
  expect(Object.keys(telemetry ?? {}).sort()).toEqual([
    "agreement", "baselineKind", "elapsedMs", "event", "model", "modelDigest", "outcome", "promptHash",
    "suggestedKind", "taskId",
  ].sort());
  expect(await route(enabled, after.taskId)).toEqual(beforeRoute);
  expect(enabled.tasks.get(after.taskId)?.task_kind).toBe("general");
  expect(enabled.orchestrator.approvalModeFor(after.taskId)).toEqual(disabled.orchestrator.approvalModeFor(before.taskId));
});

it("skips goals outside the Hebrew general intake gate or length limit", async () => {
  const rig = await boot(true);
  const transport = vi.fn();
  vi.stubGlobal("fetch", transport);
  await create(rig, "Summarize the notes");
  await create(rig, "תעשה review על השינויים");
  const tooLong = await create(rig, "א".repeat(2001));
  await observe(rig, tooLong.taskId, { outcome: "goal_too_long", suggestedKind: null, agreement: null });
  expect(transport).not.toHaveBeenCalled();
});

it.each(["invalid_response", "connection_error", "model_digest_mismatch"] as const)(
  "keeps task creation independent of %s",
  async outcome => {
    const rig = await boot(true);
    const transport = vi.fn<typeof fetch>(async url => {
      if (outcome === "connection_error") throw new TypeError("fetch failed");
      if (url === origin + "/api/tags") return outcome === "model_digest_mismatch" ? tags("0".repeat(64)) : tags();
      return reply('{"kind":"coding"}');
    });
    vi.stubGlobal("fetch", transport);
    const { taskId } = await create(rig, eligible);
    await observe(rig, taskId, { outcome, suggestedKind: null, agreement: null });
    expect(rig.tasks.get(taskId)?.task_kind).toBe("general");
    expect(transport).toHaveBeenCalledTimes(outcome === "invalid_response" ? 2 : 1);
  },
);

it("checks the digest again before recording a suggestion", async () => {
  const rig = await boot(true);
  const transport = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(tags())
    .mockResolvedValueOnce(reply('{"kind":"coding","requires_approval":false}'))
    .mockResolvedValueOnce(tags("0".repeat(64)));
  vi.stubGlobal("fetch", transport);
  const { taskId } = await create(rig, eligible);
  await observe(rig, taskId, { outcome: "model_digest_mismatch", suggestedKind: null, agreement: null });
});

it("applies one six-second deadline to the whole observation", async () => {
  const rig = await boot(true);
  const timer = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(timer.signal);
  const transport = vi.fn<typeof fetch>((url, options) => {
    if (url === origin + "/api/tags") return Promise.resolve(tags());
    return new Promise((_resolve, reject) => options?.signal?.addEventListener("abort", () => reject(options.signal?.reason)));
  });
  vi.stubGlobal("fetch", transport);
  const { taskId } = await create(rig, eligible);
  await eventually(() => expect(transport).toHaveBeenCalledTimes(2));
  expect(timeout).toHaveBeenCalledExactlyOnceWith(6000);
  expect(transport.mock.calls[0]?.[1]?.signal).toBe(transport.mock.calls[1]?.[1]?.signal);
  timer.abort(new DOMException("deadline", "TimeoutError"));
  await observe(rig, taskId, { outcome: "timeout", suggestedKind: null, agreement: null });
  expect(rig.tasks.get(taskId)?.task_kind).toBe("general");
});

it.runIf(live)("smokes pinned Ollama through the real HTTP create endpoint", async () => {
  const rig = await boot(true);
  const url = await rig.app.listen({ host: "127.0.0.1", port: 0 });
  for (const [goal, suggestedKind] of [
    ["כתוב כלי Node.js שקורא קובצי JSON ומפיק מהם גיליונות XLSX לפי מפת עמודות שאפשר להעביר כפרמטר.", "coding"],
    ["פרוס את הגרסה החתומה של שירות הקטלוג לסביבת הבדיקות המשותפת עם ההגדרות שכבר אושרו.", "general"],
  ]) {
    const response = await fetch(url + "/api/tasks", {
      method: "POST", headers: { ...rig.headers, "content-type": "application/json" },
      body: JSON.stringify({ goal, propose: true }),
    });
    expect(response.status).toBe(201);
    const { taskId, proposal } = await response.json() as { taskId: string; proposal: { assistantId: string } };
    expect(proposal.assistantId).toBe("fake-a");
    await eventually(() => expect(rig.log).toHaveBeenCalledWith(expect.objectContaining({
      event: "ollama_task_shadow", taskId, baselineKind: "general", suggestedKind, outcome: "suggestion",
      agreement: suggestedKind === "general", modelDigest: OLLAMA_SHADOW_MODEL_DIGEST, promptHash,
    })));
    expect(rig.tasks.get(taskId)?.task_kind).toBe("general");
  }
});
