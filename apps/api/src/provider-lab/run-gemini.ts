import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { ensureCredential } from "../auth/credential-file.js";
import { loadConfig } from "../config.js";
import { openDb } from "../db/index.js";
import type { GeminiShadowObservation } from "../modules/gemini-task-shadow.js";
import { buildServer } from "../server.js";
import { cases, experiment, maxRequests, timeouts, type Experiment, type Timeout } from "./gemini-experiment.js";
import { quotaDiagnostic } from "./quota.js";
import type { LabRun, Trial } from "./report.js";

export function readLiveKey() {
  const path = process.env.AOS_GEMINI_TASK_SHADOW_KEY_FILE;
  let key: string | undefined;
  try {
    if (path) key = readFileSync(path, "utf8").trim();
  } catch {
    // Report the same error for empty and inaccessible files, without including their path.
  }
  if (!key) throw new Error("Set AOS_GEMINI_TASK_SHADOW_KEY_FILE to a readable, nonempty key file.");
  return key;
}

export async function runGemini(mode: LabRun["mode"], requestCap: number, protocol: Experiment = experiment, stopAfter?: (trial: Trial) => boolean, deadlineMs?: number): Promise<LabRun> {
  if (requestCap !== maxRequests) throw new Error(`Use --max-requests ${maxRequests} for one complete paired run.`);
  const key = mode === "live" ? readLiveKey() : "FAKE-gemini-not-real";
  const root = mkdtempSync(join(tmpdir(), "aos-provider-lab-"));
  const startedAt = new Date().toISOString();
  const start = performance.now();
  const requestOffsetsMs: number[] = [];
  const interval = "minimumRequestIntervalMs" in protocol ? protocol.minimumRequestIntervalMs : 0;
  // Leave room for the longest observer deadline and its observation grace.
  const expired = (waitMs = 0) => deadlineMs !== undefined && Date.now() + waitMs + 7000 >= deadlineMs;
  let deadlineReached = false;
  let nextRequestAt = start;
  let requests = 0;
  let active = false;
  const trials: Trial[] = [];
  const shutdown: Array<() => Promise<void>> = [];
  let quota: Trial["quota"];
  const transport: typeof fetch = async (url, options) => {
    if (expired()) {
      deadlineReached = true;
      throw new Error("Lab batch deadline reached");
    }
    if (active || requests >= requestCap) throw new Error("Experiment request limit reached");
    active = true;
    requests++;
    const requestStartedAt = performance.now();
    nextRequestAt = requestStartedAt + interval;
    requestOffsetsMs.push(Math.floor(requestStartedAt - start));
    try {
      if (mode === "live") {
        const response = await fetch(url, options);
        if (response.status !== 429) return response;
        quota = await quotaDiagnostic(response);
        return new Response(null, { status: 429 });
      }
      if (mode === "mock-error") return new Response(null, { status: 503 });
      const input = JSON.parse(String(options?.body)) as { contents: [{ parts: [{ text: string }] }] };
      const match = cases.find(item => item.goal === input.contents[0].parts[0].text);
      if (!match) return new Response(null, { status: 400 });
      // Exercise both deadlines with the same slow approval case.
      if (match.id === "pilot-04") await pause(3300, undefined, { signal: options?.signal ?? undefined });
      return Response.json({ candidates: [{ content: { parts: [
        { text: JSON.stringify({ kind: match.kind, requires_approval: match.approval }) },
      ] } }] });
    } finally {
      active = false;
    }
  };

  async function boot(timeoutMs: Timeout) {
    const config = loadConfig({ AGENT_PLANE_HOME: root, AGENT_PLANE_WORKSPACE: `lab-${timeoutMs}` });
    config.assistants = { fake: { provider: "fake" } };
    if (config.scheduler) config.scheduler.enabled = false;
    const db = openDb(config.dbPath);
    const resources: { closeApp?: () => Promise<void> } = {};
    shutdown.push(async () => {
      try { await resources.closeApp?.(); } finally { db.close(); }
    });
    const observationByTask = new Map<string, GeminiShadowObservation>();
    const built = buildServer({ config, db, geminiShadowLab: {
      key, timeoutMs, fetch: transport, model: protocol.model,
      onObservation: observation => observationByTask.set(observation.taskId, observation),
    } });
    resources.closeApp = () => built.app.close();
    built.holdBoot();
    built.registry.init();
    await built.app.ready();
    const authorization = `Bearer ${ensureCredential(config.dir).secrets[0]!.secret}`;
    return async (item: typeof cases[number]): Promise<Trial> => {
      const trial = { caseId: item.id, timeoutMs };
      const response = await built.app.inject({
        method: "POST", url: "/api/tasks", headers: { authorization }, payload: { goal: item.goal },
      });
      if (response.statusCode !== 201) return { ...trial, taskCreated: false, result: { outcome: "task_error" } };
      const { taskId } = response.json<{ taskId: string }>();
      const task = built.tasks.get(taskId);
      const taskCreated = task?.state === "CREATED";
      if (task?.task_kind !== "general") return { ...trial, taskCreated, result: { outcome: "ineligible" } };
      const deadline = performance.now() + timeoutMs + 1000;
      while (!observationByTask.has(taskId) && performance.now() < deadline) await pause(10);
      const result = observationByTask.get(taskId) ?? { outcome: "missing_observation" };
      observationByTask.delete(taskId);
      return { ...trial, taskCreated, result };
    };
  }

  try {
    const [short, long] = [await boot(timeouts[0]), await boot(timeouts[1])];
    pairedTrials: for (const [index, item] of cases.entries()) {
      for (const submit of (index % 2 === 0 ? [short, long] : [long, short])) {
        // Wait before creating the task so the observer's timeout measures only the provider call.
        if (expired(Math.max(0, nextRequestAt - performance.now()))) {
          deadlineReached = true;
          break pairedTrials;
        }
        while (performance.now() < nextRequestAt) {
          await pause(Math.ceil(nextRequestAt - performance.now()));
        }
        quota = undefined;
        const trial = await submit(item);
        if (quota && trial.result.outcome === "http_error" && trial.result.status === 429) trial.quota = quota;
        trials.push(trial);
        if (deadlineReached || stopAfter?.(trial)) break pairedTrials;
      }
    }
  } finally {
    try { await Promise.all(shutdown.map(close => close())); }
    finally { rmSync(root, { recursive: true, force: true }); }
  }
  return {
    schemaVersion: 1, id: randomUUID(), experiment: protocol, mode, startedAt, finishedAt: new Date().toISOString(),
    ...(deadlineReached ? { batchStopped: "deadline" as const } : {}),
    requestCap, requests, trials, ...(interval ? { requestOffsetsMs } : {}),
  };
}
