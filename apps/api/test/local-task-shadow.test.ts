import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as immediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { ensureCredential } from "../src/auth/credential-file.js";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db/index.js";
import * as local from "../src/modules/local-task-shadow.js";
import { buildServer } from "../src/server.js";

const goal = "תקן את המונה כך שיכלול גם את השורה האחרונה.";
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  try { for (const close of cleanup.splice(0)) await close(); }
  finally { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); }
});

async function boot(flag?: string) {
  vi.stubEnv("AOS_LOCAL_TASK_SHADOW", flag);
  vi.stubEnv("AOS_GEMINI_TASK_SHADOW", undefined);
  vi.stubEnv("AOS_OLLAMA_TASK_SHADOW", undefined);
  const root = mkdtempSync(join(tmpdir(), "local-task-shadow-"));
  const config = loadConfig({ AGENT_PLANE_HOME: root, AGENT_PLANE_WORKSPACE: "shadow-test" });
  config.assistants = { "fake-a": { provider: "fake" } };
  if (config.scheduler) config.scheduler.enabled = false;
  const db = openDb(config.dbPath);
  const built = buildServer({ config, db });
  cleanup.push(async () => {
    try { await built.app.close(); }
    finally { db.close(); rmSync(root, { recursive: true, force: true }); }
  });
  const log = vi.spyOn(built.app.log, "info");
  built.holdBoot();
  built.registry.init();
  await built.registry.syncAll();
  await built.app.ready();
  const headers = { authorization: `Bearer ${ensureCredential(config.dir).secrets[0]!.secret}` };
  return { ...built, log, db, headers };
}

async function exercise(rig: Awaited<ReturnType<typeof boot>>) {
  const { app, headers, tasks, db } = rig;
  const response = await app.inject({ method: "POST", url: "/api/tasks", headers, payload: { goal, propose: true } });
  expect(response.statusCode).toBe(201);
  const { taskId, proposal } = response.json();
  await immediate();
  const route = await app.inject({ method: "POST", url: `/api/tasks/${taskId}/route`, headers });
  expect(route.statusCode).toBe(200);
  const task = tasks.get(taskId)!;
  expect(task).toMatchObject({ state: "CREATED", task_kind: "general", classifier_version: 1 });
  expect(db.prepare("SELECT COUNT(*) AS n FROM approvals").get()).toEqual({ n: 0 });
  return { proposal, route: route.json(), intent: task.intent_json, envelope: JSON.parse(task.envelope, (key, value) => key === "taskId" && value === taskId ? "<task>" : value) };
}

it("only observes with explicit opt-in and leaves the task, proposal, route and approvals unchanged", async () => {
  const network = vi.fn().mockRejectedValue(new Error("unexpected request"));
  vi.stubGlobal("fetch", network);
  const factory = vi.spyOn(local, "createLocalTaskShadow");
  const off = await boot();
  const baseline = await exercise(off);
  expect(factory).not.toHaveBeenCalled();
  expect(off.tasks.onCreated).toBeUndefined();
  const on = await boot("1");
  expect(await exercise(on)).toEqual(baseline);
  expect(factory).toHaveBeenCalledTimes(1);
  expect(on.log).toHaveBeenCalledWith(expect.objectContaining({
    event: "local_task_shadow", outcome: "suggestion", baselineKind: "general",
    suggestedKind: "coding", agreement: false, minimumMargin: 1.6,
  }));
  expect(network).not.toHaveBeenCalled();
});

it("keeps intake available if fitting fails", async () => {
  vi.spyOn(local, "createLocalTaskShadow").mockImplementation(() => { throw new Error("private"); });
  const rig = await boot("1");
  await exercise(rig);
  expect(rig.log).not.toHaveBeenCalledWith(expect.objectContaining({ event: "local_task_shadow" }));
});

it("bounds inputs, records abstention without prompts and stops after close", async () => {
  const info = vi.fn();
  const model = local.fitLocalModel();
  const score = vi.spyOn(model, "score");
  const shadow = local.createLocalTaskShadow({ info }, model);
  await shadow.observe("a", "English only", "general");
  await shadow.observe("b", goal, "review");
  await shadow.observe("c", "א".repeat(2001), "general");
  expect(score).not.toHaveBeenCalled();
  await shadow.observe("d", "אני צריך משהו", "general");
  expect(info).toHaveBeenCalledWith(expect.objectContaining({
    outcome: "abstained", predictedKind: "coding", suggestedKind: null, agreement: false,
  }));
  expect(Object.keys(info.mock.calls[0]![0]).sort()).toEqual([
    "agreement", "baselineKind", "elapsedMs", "event", "margin", "minimumMargin", "model",
    "outcome", "predictedKind", "suggestedKind", "taskId", "trainingDigest",
  ]);
  await shadow.observe("e", "תזכיר לי לאסוף את החבילה מחר בבוקר", "general");
  expect(info).toHaveBeenLastCalledWith(expect.objectContaining({ agreement: true, outcome: "agreement" }));
  score.mockImplementationOnce(() => { throw new Error("FAKE-private-not-real"); });
  await shadow.observe("f", goal, "general");
  expect(info).toHaveBeenLastCalledWith(expect.objectContaining({ outcome: "observation_failed" }));
  expect(JSON.stringify(info.mock.calls)).not.toMatch(/FAKE-private|[א-ת]/);
  info.mockImplementation(() => { throw new Error("closed"); });
  await expect(shadow.observe("g", goal, "general")).resolves.toBeUndefined();
  shadow.close();
  await shadow.observe("h", goal, "general");
  expect(score).toHaveBeenCalledTimes(4);
});
