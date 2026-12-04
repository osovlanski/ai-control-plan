import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { FakeAdapter } from "@agent-plane/adapters";
import type { AssistantId } from "@agent-plane/core";
import { credentialPath, readCredential } from "../src/auth/credential-file.js";
import { loadConfig, type ResolvedModelsConfig } from "../src/config.js";
import { openDb } from "../src/db/index.js";
import type { CatalogSource } from "../src/modules/model-catalog.js";
import { routingHistory } from "../src/modules/router.js";
import { buildServer } from "../src/server.js";

const codex = "a-codex" as AssistantId;
const bedrock = "b-bedrock" as AssistantId;
const gemini = "c-gemini" as AssistantId;
const ergoModel = "amazon.ergo-1.0";
const geminiModel = "google/gemini-flash";
const research = "Research the available literature and summarize findings";
const coding = "Implement a parser and run its tests";
let cleanup: (() => Promise<void>) | undefined;

afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
  vi.restoreAllMocks();
});

async function boot({
  policy = { preferLowerCost: true } as ResolvedModelsConfig["costRouting"],
  validBedrockPrice = true, history = true, approval = "auto-approve" as const,
}: {
  policy?: ResolvedModelsConfig["costRouting"]; validBedrockPrice?: boolean; history?: boolean;
  approval?: "auto-approve" | "prompt-on-escalation";
} = {}) {
  const home = mkdtempSync(join(tmpdir(), "operator-cost-"));
  const config = loadConfig({ AGENT_PLANE_HOME: home });
  config.assistants = {
    [codex]: { provider: "openai", accountKind: "subscription" },
    [bedrock]: { provider: "bedrock", accountKind: "api", costRouting: { taskKinds: ["coding", "research"], servingModel: ergoModel } },
    [gemini]: { provider: "openrouter", accountKind: "api", costRouting: { taskKinds: ["research"] }, options: { model: geminiModel } },
  };
  config.execution.harnessModes.single = true;
  config.policy.approvalMode = approval;
  config.models.costRouting = policy;
  const clock = new Date();
  const prices: CatalogSource = {
    name: "test-tariffs",
    collect: async () => ({
      observations: [
        { modelId: ergoModel, provider: "bedrock", appliesTo: { servingProvider: validBedrockPrice ? "bedrock" : "openrouter", accountKind: "api" }, rate: 10 },
        { modelId: geminiModel, provider: "openrouter", appliesTo: { servingProvider: "openrouter", accountKind: "api" }, rate: 1 },
        { modelId: "sol", provider: "openai", appliesTo: { servingProvider: "openai", accountKind: "api" }, rate: 0 },
      ].map(({ modelId, provider, appliesTo, rate }) => {
        const provenance = { source: "manual" as const, tier: "manual" as const, observedAt: clock.toISOString(), normalizationVersion: "1", attribution: "Fake tariff" };
        return { modelId, provider, provenance, pricing: [
          { inputPerMtok: rate, outputPerMtok: rate, currency: "USD" as const, pricingVersion: "test", appliesTo, provenance },
        ] };
      }),
    }),
  };
  const db = openDb(config.dbPath);
  const server = buildServer({ config, db, now: () => clock, modelCatalogSources: [prices] });
  cleanup = async () => {
    try {
      await server.orchestrator.shutdown();
      await server.app.close();
    } finally {
      db.close();
      rmSync(home, { recursive: true, force: true });
    }
  };

  server.registry.init();
  const providers = [
    { id: codex, provider: "openai", selector: "sol" },
    { id: bedrock, provider: "bedrock", selector: "DEFAULT" },
    { id: gemini, provider: "openrouter", selector: geminiModel },
  ];
  const adapters = new Map(providers.map(({ id, provider, selector }) => {
    const fake = new FakeAdapter(id, undefined, { models: [{ id: selector }] });
    const describe = fake.describe.bind(fake);
    vi.spyOn(fake, "describe").mockImplementation(async () => {
      const manifest = await describe();
      return { ...manifest, provider, ...(id === gemini ? { providerDetail: { ...manifest.providerDetail, experimental: true } } : {}) };
    });
    return [String(id), fake];
  }));
  vi.spyOn(server.registry, "adapter").mockImplementation(id => adapters.get(id)!);
  await server.registry.syncAll();
  await server.modelCatalog.refresh();

  // Ended fake cohorts provide a per-task token estimate. No historical USD
  // amounts are needed, and Gemini has cheap coding samples but no qualification.
  if (history) {
    for (const { id, selector } of providers) {
      for (const goal of [coding, research]) {
        const { taskId } = server.tasks.create({ goal });
        const runId = `${taskId}-history`;
        const at = new Date(clock.getTime() - 60_000).toISOString();
        db.prepare("INSERT INTO runs(id,task_id,assistant_id,state,started_at,ended_at,model_requested) VALUES (?,?,?,'ENDED_OK',?,?,?)")
          .run(runId, taskId, id, at, at, selector);
        db.prepare("INSERT INTO events(run_id,seq,ts,type,payload) VALUES (?,1,?,'usage.updated',?)")
          .run(runId, at, JSON.stringify({ inputTokens: 9000, outputTokens: 1000 }));
      }
    }
  }

  const headers = { authorization: `Bearer ${readCredential(credentialPath(config.dir)).secrets[0]!.secret}` };
  const post = (url: string, payload: object = {}) => server.app.inject({ method: "POST", url, headers, payload });
  const start = async (goal: string, assistantId?: AssistantId) => {
    const created = await post("/api/tasks", { goal });
    expect(created.statusCode).toBe(201);
    const { taskId } = created.json<{ taskId: string }>();
    const response = await post(`/api/tasks/${taskId}/start`, assistantId ? { assistantId } : {});
    return { taskId, response, settle: () => server.orchestrator.waitForSettled(taskId) };
  };
  return { start, db };
}

it("selects the priced Bedrock route for coding and the cheaper qualified Gemini route for research", async () => {
  const { start, db } = await boot();
  const code = await start(coding);
  expect(code.response.statusCode).toBe(200);
  expect(code.response.json()).toMatchObject({ assistantId: bedrock, explanation: { costModel: "DEFAULT" } });
  const candidates = code.response.json().explanation.candidates;
  expect(candidates.find((c: { assistantId: string }) => c.assistantId === gemini).filterFailures.join(" ")).toContain("no declared qualification for coding");
  expect(candidates.find((c: { assistantId: string }) => c.assistantId === codex).cost.reason).toContain("Subscription uses quota");
  expect(await code.settle()).toBe("COMPLETED");
  expect(db.prepare("SELECT model_requested FROM runs WHERE task_id = ?").get(code.taskId)).toEqual({ model_requested: "DEFAULT" });

  const read = await start(research);
  expect(read.response.statusCode).toBe(200);
  expect(read.response.json()).toMatchObject({ assistantId: gemini, explanation: { costModel: geminiModel } });
  expect(await read.settle()).toBe("COMPLETED");
});

it("rejects Bedrock above the hard USD estimate cap and does not pass unknown subscription cost", async () => {
  const { start, db } = await boot({ policy: { preferLowerCost: true, maxTaskUsd: 0.05 } });
  const code = await start(coding);
  expect(code.response.statusCode).toBe(422);
  expect(code.response.body).toContain("high cost $0.1 exceeds remaining USD budget $0.05");
  expect(code.response.body).toContain("Cannot verify the USD budget: Subscription uses quota");
  expect(db.prepare("SELECT 1 FROM runs WHERE task_id = ?").get(code.taskId)).toBeUndefined();
  const read = await start(research);
  expect(read.response.statusCode).toBe(200);
  expect(read.response.json().assistantId).toBe(gemini);
  expect(await read.settle()).toBe("COMPLETED");
});

it.each([
  { validBedrockPrice: false },
  { history: false },
  { policy: { preferLowerCost: false } },
])("falls back to existing policy without comparable cost ($validBedrockPrice/$history/$policy)", async options => {
  const { start } = await boot(options);
  const task = await start(coding);
  expect(task.response.statusCode).toBe(200);
  expect(task.response.json().assistantId).toBe(codex);
  expect(await task.settle()).toBe("COMPLETED");
});

it.each([[coding, bedrock, "DEFAULT"], [research, gemini, geminiModel]])("ranks eligible checkpoint successors for %s", async (goal, target, selector) => {
  const { start, db } = await boot();
  const task = await start(`${goal} [FAKE:FAIL]`, codex);
  expect(task.response.statusCode).toBe(200);
  expect(await task.settle()).toBe("COMPLETED");
  expect(routingHistory(db, task.taskId).at(-1)).toMatchObject({
    chosen: target, explanation: { origin: "failover", costModel: selector, ruleFired: expect.stringContaining("lowest estimated USD") },
  });
  expect(db.prepare("SELECT checkpoint_id, to_run_id FROM handoffs WHERE task_id = ?").get(task.taskId)).toMatchObject({
    checkpoint_id: expect.any(String), to_run_id: expect.any(String),
  });
});

it("excludes cheaper runtimes that cannot enforce required approvals", async () => {
  const { start } = await boot({ approval: "prompt-on-escalation" });
  const task = await start(research);
  expect(task.response.statusCode).toBe(422);
  expect(task.response.body).toContain("runtime cannot enforce prompt-on-escalation approval mode");
});

it("checks the remaining USD budget after spending on a failed attempt", async () => {
  const { start, db } = await boot({ policy: { preferLowerCost: true, maxTaskUsd: 0.1 } });
  const task = await start(`${research} [FAKE:FAIL]`);
  expect(task.response.statusCode).toBe(200);
  expect(task.response.json().assistantId).toBe(gemini);
  expect(await task.settle()).toBe("WAITING_INPUT");
  const fallback = routingHistory(db, task.taskId).at(-1);
  expect(fallback).toMatchObject({ chosen: null, explanation: { origin: "failover", remainingUsd: expect.any(Number) } });
  expect(JSON.stringify(fallback)).toContain("high cost $0.1 exceeds remaining USD budget");
  expect(db.prepare("SELECT assistant_id FROM runs WHERE task_id = ?").all(task.taskId)).toEqual([{ assistant_id: gemini }]);
});
