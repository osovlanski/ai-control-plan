import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { CodexAdapter } from "@agent-plane/adapters";
import type { AssistantId } from "@agent-plane/core";
import { credentialPath, readCredential } from "../src/auth/credential-file.js";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db/index.js";
import { routingHistory } from "../src/modules/router.js";
import { buildServer } from "../src/server.js";

const primary = "a-codex" as AssistantId;
const newer = "gpt-6.2-sol";
const older = "gpt-5.6-sol";
const models = [newer, older].map(id => ({ id, displayName: id }));
let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function boot({ deny = false, auto = true, evidence = "fresh", disableBackup = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), "operator-catalog-"));
  const config = loadConfig({ AGENT_PLANE_HOME: home });
  config.assistants = {
    [primary]: { provider: "openai", accountKind: "subscription", options: { models } },
    "c-backup": { provider: "fake" },
  };
  config.accounts = {
    enforce: false, defaultLimit: null, maxInheritedKeys: 3,
    groups: { personal: { provider: "openai", limit: 1, members: [{ assistant: primary, runAs: "plane" }] } },
  };
  if (evidence !== "missing") {
    config.assistants[primary]!.accountCatalog = {
      account: evidence === "wrong-account" ? "other" : "personal", accountKind: "subscription", runAs: "plane",
      observedAt: "2026-12-03T00:00:00Z",
      expiresAt: evidence === "stale" ? "2026-12-04T00:00:00Z" : "2026-12-06T00:00:00Z", models: [older],
    };
  }
  config.execution.harnessModes.single = true;
  config.failover.auto = auto;
  const now = () => new Date("2026-12-04T12:00:00Z");
  const db = openDb(config.dbPath);
  const server = buildServer({ config, db, now, modelCatalogSources: [] });
  cleanup = async () => {
    try {
      await server.orchestrator.shutdown();
      await server.app.close();
    } finally {
      db.close();
      rmSync(home, { recursive: true, force: true });
    }
  };

  const executable = join(home, "fake-codex");
  const terminal = deny
    ? { type: "turn.failed", error: { message: 'HTTP 400 model_not_found: model_not_in_accessible_catalog' } }
    : { type: "turn.completed", usage: { input_tokens: 12, cached_input_tokens: 0, output_tokens: 3 } };
  writeFileSync(executable, `#!/usr/bin/env node
process.stdin.resume();
process.stdin.on("end", () => {
  const args = process.argv.slice(2);
  const model = args[args.indexOf("--model") + 1];
  const terminal = ${JSON.stringify(terminal)};
  const events = [{ type: "thread.started", thread_id: "fake-thread" },
    { type: "item.completed", item: { id: "model", type: "agent_message", text: "requested=" + model } },
    terminal];
  for (const event of events) console.log(JSON.stringify(event));
});
`, { mode: 0o700 });
  vi.stubEnv("TEST_CODEX_KEY", "FAKE-codex-not-real");
  server.registry.init();
  const actualAdapter = server.registry.adapter.bind(server.registry);
  const codex = new CodexAdapter(primary, { models, authEnvVars: ["TEST_CODEX_KEY"], codex: { codexPathOverride: executable } });
  vi.spyOn(server.registry, "adapter").mockImplementation(id => id === primary ? codex : actualAdapter(id));
  await server.registry.syncAll();
  if (disableBackup) server.registry.setOperatorState("c-backup", "disabled", now);
  const headers = { authorization: `Bearer ${readCredential(credentialPath(config.dir)).secrets[0]!.secret}` };
  const post = (url: string, payload: object = {}) => server.app.inject({ method: "POST", url, headers, payload });
  const create = async (overrides?: object) => {
    const response = await post("/api/tasks", { goal: "Summarize the request", ...(overrides ? { overrides } : {}) });
    expect(response.statusCode).toBe(201);
    const { taskId } = response.json<{ taskId: string }>();
    return { id: taskId, start: () => post(`/api/tasks/${taskId}/start`), settle: () => server.orchestrator.waitForSettled(taskId) };
  };
  const runs = (id: string) => db.prepare("SELECT assistant_id, model_requested FROM runs WHERE task_id = ? ORDER BY rowid").all(id);
  return { create, runs, db, server };
}

it("dispatches the configured Sol alternative through the Codex CLI and records the excluded model", async () => {
  const { create, runs, db } = await boot();
  const task = await create();
  const response = await task.start();
  expect(response.statusCode).toBe(200);
  expect(await task.settle()).toBe("COMPLETED");
  expect(runs(task.id)).toEqual([{ assistant_id: primary, model_requested: older }]);
  expect(response.json().explanation.candidates[0].excludedModels[newer]).toMatch(/fresh subscription catalog/);
  expect(db.prepare("SELECT summary FROM events WHERE type = 'message' AND summary = ?").get(`requested=${older}`)).toBeDefined();
});

it.each([primary, undefined])("refuses an explicit unavailable selector with account-specific remediation (assistant %s)", async assistantId => {
  const { create, runs } = await boot();
  const task = await create({ ...(assistantId ? { assistantId } : {}), model: newer });
  const response = await task.start();
  expect(response.statusCode).toBe(422);
  expect(response.json().explanation.candidates[0].filterFailures.join(" ")).toContain("refresh the account catalog");
  expect(runs(task.id)).toEqual([]);
});

it.each(["missing", "stale", "wrong-account"])("leaves %s catalog evidence unknown", async evidence => {
  const { create, runs } = await boot({ evidence });
  const task = await create({ model: newer });
  expect((await task.start()).statusCode).toBe(200);
  expect(await task.settle()).toBe("COMPLETED");
  expect(runs(task.id)).toEqual([{ assistant_id: primary, model_requested: newer }]);
});

it.each([
  { auto: true, disableBackup: false, state: "COMPLETED", expected: [primary, "c-backup"] },
  { auto: true, disableBackup: true, state: "WAITING_INPUT", expected: [primary] },
  { auto: false, disableBackup: false, state: "WAITING_INPUT", expected: [primary] },
])("checkpoints a live catalog denial with auto=$auto and backup disabled=$disableBackup", async ({ auto, disableBackup, state, expected }) => {
  const { create, runs, db, server } = await boot({ auto, disableBackup, deny: true });
  const task = await create();
  expect((await task.start()).statusCode).toBe(200);
  expect(await task.settle()).toBe(state);
  expect(runs(task.id)).toMatchObject(expected.map(assistant_id => ({ assistant_id })));
  expect(server.checkpoints.latest(task.id)).toBeDefined();
  if (auto) expect(JSON.stringify(routingHistory(db, task.id).at(-1))).toContain("model_not_in_accessible_catalog");
  if (expected.length === 2) expect(db.prepare("SELECT checkpoint_id, to_run_id FROM handoffs WHERE task_id = ?").get(task.id)).toMatchObject({
    checkpoint_id: expect.any(String), to_run_id: expect.any(String),
  });
});
