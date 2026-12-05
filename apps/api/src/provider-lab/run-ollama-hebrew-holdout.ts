import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { CLASSIFIER_VERSION, TASK_KINDS, type TaskKind } from "@agent-plane/core";
import { ensureCredential } from "../auth/credential-file.js";
import { loadConfig } from "../config.js";
import { openDb } from "../db/index.js";
import { buildServer } from "../server.js";
import type { GeminiShadowObservation } from "../modules/gemini-task-shadow.js";
import { atomicWrite } from "./results.js";
import { ollamaSystemPrompt, runOllama } from "./run-ollama.js";

const fixtureDigest = "ff23ac329dfb102c4871a292eaa9e848a758b2904f1479071299ba6d47344a29";
const modelDigest = "500a1f067a9f782620b40bee6f7b0c89e17ae61f686b92c24933e4ca4b2b8b41";
const model = "qwen3:8b";
const ollamaVersion = "0.40.18";

interface Fixture {
  id: string;
  goal: string;
  kind: TaskKind;
  approval: boolean;
}

async function captureIntake(fixtures: readonly Fixture[], runtime: string) {
  const config = loadConfig({ AGENT_PLANE_HOME: runtime, AGENT_PLANE_WORKSPACE: "hebrew-holdout" });
  config.assistants = { fake: { provider: "fake" } };
  if (config.scheduler) config.scheduler.enabled = false;
  const db = openDb(config.dbPath);
  let closeApp: (() => Promise<void>) | undefined;
  try {
    const captured: { prompt: string; goal: string }[] = [];
    const observations = new Map<string, GeminiShadowObservation>();
    const built = buildServer({
      config,
      db,
      geminiShadowLab: {
        key: "FAKE-gemini-not-real",
        timeoutMs: 6000,
        fetch: (_url, options) => {
          const request = JSON.parse(String(options?.body)) as {
            systemInstruction: { parts: [{ text: string }] };
            contents: [{ parts: [{ text: string }] }];
          };
          captured.push({
            prompt: request.systemInstruction.parts[0].text,
            goal: request.contents[0].parts[0].text,
          });
          return Promise.resolve(Response.json({ candidates: [{ content: { parts: [
            { text: '{"kind":"general","requires_approval":false}' },
          ] } }] }));
        },
        onObservation: observation => observations.set(observation.taskId, observation),
      },
    });
    closeApp = () => built.app.close();
    built.holdBoot();
    built.registry.init();
    await built.app.ready();
    const authorization = `Bearer ${ensureCredential(config.dir).secrets[0]!.secret}`;
    const results = [];
    for (const fixture of fixtures) {
      const response = await built.app.inject({
        method: "POST", url: "/api/tasks", headers: { authorization }, payload: { goal: fixture.goal },
      });
      assert.equal(response.statusCode, 201, fixture.id);
      const { taskId } = response.json<{ taskId: string }>();
      const stored = built.tasks.get(taskId);
      assert.equal(stored?.task_kind, "general", fixture.id);
      assert.equal(stored?.classifier_version, CLASSIFIER_VERSION, fixture.id);
      assert.equal(stored?.state, "CREATED", fixture.id);
      const deadline = performance.now() + 7000;
      while (!observations.has(taskId) && performance.now() < deadline) await pause(10);
      assert.equal(observations.get(taskId)?.outcome, "suggestion", fixture.id);
      assert.equal(captured.length, results.length + 1, fixture.id);
      const request = captured.at(-1)!;
      assert.equal(request.prompt, ollamaSystemPrompt, fixture.id);
      assert.equal(request.goal, stored.goal, fixture.id);
      results.push({ ...fixture, goal: request.goal, intakeKind: stored.task_kind, classifierVersion: stored.classifier_version });
    }
    return results;
  } finally {
    try { await closeApp?.(); } finally { db.close(); }
  }
}

const revisionProtocolDigest = "fa1a917a6d3bc1a4bab4bdbc178dea8d7b7d9c30461f3ef96a2243f09576ca08";

async function runPromptRevision(output: string, runtime: string, mode: "preflight" | "live") {
  const bytes = readFileSync(join(output, "protocol.json"));
  assert.equal(createHash("sha256").update(bytes).digest("hex"), revisionProtocolDigest);
  const protocol = JSON.parse(bytes.toString("utf8")) as {
    originalPrompt: string;
    revisedPrompt: string;
    selectionMethod: string;
    cases: (Fixture & { pair: string })[];
    diagnostics: Fixture[];
  };
  assert.equal(protocol.originalPrompt, ollamaSystemPrompt);
  const approvalOffset = ollamaSystemPrompt.indexOf("Local changes");
  assert.ok(approvalOffset > 0 && protocol.revisedPrompt.endsWith(ollamaSystemPrompt.slice(approvalOffset)));
  const fixtures = [...protocol.cases, ...protocol.diagnostics];
  assert.equal(protocol.cases.length, 32);
  assert.equal(protocol.diagnostics.length, 2);
  assert.equal(new Set(fixtures.map(item => item.id)).size, 34);
  assert.equal(new Set(fixtures.map(item => item.goal)).size, 34);
  for (const kind of TASK_KINDS) assert.equal(protocol.cases.filter(item => item.kind === kind).length, 8);
  const intake = await captureIntake(fixtures, runtime);
  if (mode === "preflight") {
    process.stdout.write(`Verified ${intake.length} cases through the existing intake and shadow hook.\n`);
    return;
  }

  const file = join(output, "results.json");
  assert.ok(!existsSync(file), "Prompt revision already has live results.");
  await verifyOllamaVersion();
  const batchCases = intake.flatMap(({ id, goal, kind, approval }, index) => {
    const original = { id: `${id}:original`, goal, kind, approval, systemPrompt: protocol.originalPrompt };
    const revised = { id: `${id}:revised`, goal, kind, approval, systemPrompt: protocol.revisedPrompt };
    const originalFirst = index < 32 ? Math.floor(index / 4) % 2 === 0 : index === 32;
    return originalFirst ? [original, revised] : [revised, original];
  });
  const run = await runOllama(modelDigest, model, { id: "ollama-hebrew-prompt-revision-v1", cases: batchCases });
  atomicWrite(file, JSON.stringify({ ...run, protocolDigest: revisionProtocolDigest, ollamaVersion, intake }, null, 2) + "\n");
  process.stdout.write(`Saved ${run.trials.length} live trials to ${file}\n`);
}

async function verifyOllamaVersion() {
  const response = await fetch("http://127.0.0.1:11434/api/version", {
    redirect: "error", signal: AbortSignal.timeout(6000),
  });
  assert.ok(response.ok);
  assert.equal((await response.json() as { version: string }).version, ollamaVersion);
}

async function main() {
  const [output, runtime, mode, experiment] = process.argv.slice(2);
  assert.ok(output && runtime && (mode === "preflight" || mode === "live"));
  if (experiment === "prompt-revision") return runPromptRevision(output, runtime, mode);
  assert.equal(experiment, undefined);
  const bytes = readFileSync(join(output, "fixtures.json"));
  assert.equal(createHash("sha256").update(bytes).digest("hex"), fixtureDigest);
  const { cases, selectionMethod } = JSON.parse(bytes.toString("utf8")) as { cases: Fixture[]; selectionMethod: string };
  assert.equal(cases.length, 32);
  assert.equal(new Set(cases.map(item => item.id)).size, 32);
  assert.equal(new Set(cases.map(item => item.goal)).size, 32);
  for (const kind of TASK_KINDS) assert.equal(cases.filter(item => item.kind === kind).length, 8);

  const intake = await captureIntake(cases, runtime);
  if (mode === "preflight") {
    process.stdout.write(`Verified all ${intake.length} frozen fixtures through task intake and the shadow eligibility hook.\n`);
    return;
  }

  const file = join(output, "results.json");
  assert.ok(!existsSync(file), "Holdout already has live results.");
  await verifyOllamaVersion();
  const run = await runOllama(modelDigest, model, {
    id: "ollama-hebrew-intake-holdout-v1",
    cases: intake.map(({ id, goal, kind, approval }) => ({ id, goal, kind, approval })),
  });
  atomicWrite(file, JSON.stringify({ ...run, fixtureDigest, selectionMethod, ollamaVersion, intake }, null, 2) + "\n");
  process.stdout.write(`Saved ${run.trials.length} live trials to ${file}\n`);
}

try {
  await main();
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exitCode = 1;
}
