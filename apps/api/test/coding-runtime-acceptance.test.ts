/** Offline only. The SDK launches a local executable. The other runs use the existing scripted adapters. */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { CodexAdapter } from "@agent-plane/adapters";
import type { AssistantId } from "@agent-plane/core";
import { rotateNamedCredential } from "../src/auth/credential-file.js";
import { bootRig, type Rig } from "./helpers/composer-cockpit.js";
import { eventually } from "./helpers/wait.js";

const codex = "fake-codex" as AssistantId;
const claude = "fake-claude" as AssistantId;
const models = ["gpt-6-luna", "gpt-6.2-sol", "gpt-6.3-astra"].map(id => ({ id, displayName: id }));
let rig: Rig;
const git = (...args: string[]) => execFileSync("git", ["-C", rig.repo, ...args], { encoding: "utf8" }).trim();
async function boot(sdk = false) {
  rig = await bootRig({
    assistants: {
      [claude]: { provider: "fake", options: { harness: "claude-code", reviewIsolation: true } },
      [codex]: { provider: sdk ? "openai" : "fake", options: sdk ? { models } : { harness: "codex", reviewIsolation: true } },
    },
    configure: c => { c.models.selection.applyEffort = true; },
    serverDeps: { modelCatalogSources: [] },
  });
  git("config", "user.email", "fixture@example.invalid");
  git("config", "user.name", "Fixture");
}
afterEach(async () => {
  await rig?.built.orchestrator.shutdown();
  await rig?.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function quota(id: string, used: number) {
  rig.db.prepare("INSERT INTO quota_snapshots(assistant_id, window, used_percent, source, observed_at) VALUES (?, '5h', ?, 'runtime-probe', ?)")
    .run(id, used, new Date().toISOString());
}
const post = (url: string, payload: object, headers = rig.auth()) => rig.built.app.inject({ method: "POST", url, headers, payload });
const get = (url: string, headers = rig.auth()) => rig.built.app.inject({ method: "GET", url, headers });
const runs = (id: string) => rig.db.prepare("SELECT assistant_id FROM runs WHERE task_id = ? ORDER BY rowid").pluck().all(id);

it("routes a confirmed narrow request through the Codex SDK, verifies the edit and reads back the exact commit once", async () => {
  await boot(true);
  rig.config.mcp.repos = { fixture: rig.repo };
  const binary = join(rig.root, "codex-fixture");
  writeFileSync(binary, `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const value = key => args[args.indexOf(key) + 1];
process.stdin.resume();
process.stdin.on("end", () => {
  if (!args.includes("--cd") || value("--sandbox") !== "workspace-write") process.exit(1);
  process.chdir(value("--cd"));
  const src = fs.readFileSync("sum.cjs", "utf8");
  fs.writeFileSync("sum.cjs", src.replace("a - b", "a + b"));
  fs.writeFileSync("test.cjs", "require('node:assert/strict').equal(require('./sum.cjs')(4, 3), 7)");
  fs.writeFileSync(${JSON.stringify(join(rig.root, "request.json"))}, JSON.stringify([value("--model"), args.find(x => x.startsWith("model_reasoning_effort="))]));
  console.log(JSON.stringify({ type: "thread.started", thread_id: "fixture-thread" }));
  console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 12, output_tokens: 3, cached_input_tokens: 0 } }));
});
`, { mode: 0o700 });
  vi.stubEnv("TEST_CODEX_KEY", "FAKE-sdk-not-real");
  const adapter = new CodexAdapter(codex, { models, authEnvVars: ["TEST_CODEX_KEY"], codex: { codexPathOverride: binary } });
  const other = rig.built.registry.adapter.bind(rig.built.registry);
  vi.spyOn(rig.built.registry, "adapter").mockImplementation(id => id === codex ? adapter : other(id));
  await rig.built.registry.sync(codex);
  quota(claude, 100);
  writeFileSync(join(rig.repo, "package.json"), JSON.stringify({ name: "fixture", packageManager: "npm@10.0.0", scripts: { test: "node test.cjs" } }));
  writeFileSync(join(rig.repo, ".gitignore"), ".npm/\n");
  writeFileSync(join(rig.repo, "sum.cjs"), "module.exports = (a, b) => a - b;\n");
  git("add", ".");
  git("commit", "-qm", "fixture");
  const base = git("rev-parse", "HEAD");

  const grant = (name: string, caps: string[]) => ({
    authorization: `Bearer ${rotateNamedCredential(rig.config.dir, name, 0, caps).secret}`,
  });
  const read = grant("reader", ["tasks.read", "routing.read", "events.read"]);
  expect((await get("/api/meta", read)).json()).toMatchObject({ authRequired: true, apiVersion: expect.any(String) });
  expect((await get("/api/health", read)).json()).toMatchObject({ status: "ok" });
  expect((await get("/api/assistants", read)).json()).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: claude, quota: expect.objectContaining({ usedPercent: 100 }) }),
    expect.objectContaining({ id: codex, provider: "openai" }),
  ]));
  const create = grant("creator", ["tasks.create"]);
  const start = grant("starter", ["tasks.start"]);
  const body = { repo: "fixture", goal: "Fix the subtraction typo in sum.cjs", propose: true, idempotencyKey: "FAKE-create-not-real" };
  expect((await post("/api/tasks", body, read)).statusCode).toBe(403);
  const created = await post("/api/tasks", body, create);
  expect(created.statusCode, created.body).toBe(201);
  const { taskId, proposal } = created.json();
  expect(proposal).toMatchObject({ assistantId: codex, compositionDigest: expect.stringMatching(/^sha256:/) });
  expect((await post("/api/tasks", body, create)).json()).toMatchObject({ taskId, replayed: true });
  expect(rig.built.tasks.list()).toHaveLength(1);
  const url = "/api/tasks/" + taskId;
  expect((await post(url + "/cancel", {}, read)).statusCode).toBe(403);
  const request = { confirm: { assistantId: codex, compositionDigest: proposal.compositionDigest }, idempotencyKey: "FAKE-start-not-real" };
  expect((await post(url + "/start", request, create)).statusCode).toBe(403);
  const launched = await post(url + "/start", request, start);
  expect(launched.statusCode, launched.body).toBe(200);
  expect(await rig.built.orchestrator.waitForSettled(taskId)).toBe("COMPLETED");
  expect((await post(url + "/start", request, start)).json()).toMatchObject({ runId: launched.json().runId, replayed: true });
  expect(runs(taskId)).toEqual([codex]);
  const sha = git("rev-parse", "task/" + taskId);
  expect(git("rev-parse", sha + "^")).toBe(base);
  expect(git("diff", "--name-only", base, sha)).toBe("sum.cjs\ntest.cjs");
  expect(git("status", "--porcelain")).toBe("");
  expect(JSON.parse(readFileSync(join(rig.root, "request.json"), "utf8"))).toEqual(["gpt-6-luna", 'model_reasoning_effort="high"']);
  expect((await get(url + "/routing", read)).statusCode).toBe(200);
  expect((await get(url + "/events", read)).statusCode).toBe(200);
  const result = (await get(url, read)).json();
  expect(result.verification.checks.passed).toBeGreaterThan(0);
  expect(result).toMatchObject({
    state: "COMPLETED",
    runs: [{ assistant_id: codex, modelIdentity: { requestedSelector: "gpt-6-luna", resolvedModelId: null,
      reportedEffort: "high", reportedEffortSource: "applied" } }],
    verification: { runState: "completed", passed: true, checks: { failed: 0, blocked: 0 }, evidence: { testedSha: sha, freshness: "current" } },
  });
});

it.each([[claude, codex], [codex, claude]])("prefers measured success on %s, then excludes it on exhaustion", async (winner, other) => {
  await boot();
  const goal = "Implement a parser";
  const { tasks, orchestrator } = rig.built;
  const sample = tasks.create({ goal, repoPath: rig.repo }).taskId;
  expect((await post("/api/tasks/" + sample + "/start", { assistantId: winner })).statusCode).toBe(200);
  expect(await orchestrator.waitForSettled(sample)).toBe("COMPLETED");
  const id = tasks.create({ goal, repoPath: rig.repo, profile: "best-quality" }).taskId;
  const decision = orchestrator.routeTask(id, "intake").explanation;
  expect(decision.candidates.filter(c => c.passedFilters)).toHaveLength(2);
  expect(decision.ruleFired).toContain("highest measured");
  expect(decision.chosen).toBe(winner);
  quota(winner, 100);
  expect((await post("/api/tasks/" + id + "/start", {})).statusCode).toBe(200);
  expect(await orchestrator.waitForSettled(id)).toBe("COMPLETED");
  expect(runs(id)).toEqual([other]);
  quota(other, 100);
  const blocked = tasks.create({ goal, repoPath: rig.repo }).taskId;
  const noRoute = orchestrator.routeTask(blocked, "intake").explanation;
  expect(noRoute.chosen).toBeUndefined();
  for (const c of noRoute.candidates) expect(c.filterFailures).toContain("quota exhausted");
});

it("continues a partial Codex change on Claude in the same worktree with a single handoff", async () => {
  await boot();
  quota(codex, 10);
  quota(claude, 40);
  const { taskId } = rig.built.tasks.create({ goal: "Add the helper [FAKE:WRITE:edit.txt] [FAKE:LIMIT]", repoPath: rig.repo });
  expect((await post("/api/tasks/" + taskId + "/start", {})).statusCode).toBe(200);
  expect(await rig.built.orchestrator.waitForSettled(taskId)).toBe("COMPLETED");
  expect(runs(taskId)).toEqual([codex, claude]);
  expect(git("show", "task/" + taskId + ":edit.txt")).toBe("written by fake-codex\nwritten by fake-claude");
  expect(rig.db.prepare("SELECT checkpoint_id, to_run_id FROM handoffs WHERE task_id = ?").all(taskId))
    .toMatchObject([{ checkpoint_id: expect.any(String), to_run_id: expect.any(String) }]);
});

it("runs both approved dependent coding parts on the available Codex harness", async () => {
  await boot();
  quota(claude, 100);
  const { taskId } = rig.built.tasks.create({ goal: "Implement the quota helper, add regression tests", repoPath: rig.repo });
  const adapter = rig.built.registry.adapter(codex);
  const start = adapter.start.bind(adapter);
  let partNumber = 0;
  vi.spyOn(adapter, "start").mockImplementation((run, ...rest) =>
    start({ ...run, prompt: run.prompt + " [FAKE:WRITE:part" + (++partNumber) + ".txt]" }, ...rest));
  const url = "/api/tasks/" + taskId + "/plan";
  const plan = (await get(url)).json();
  const approved = await post(url, { planDigest: plan.planDigest });
  expect(approved.statusCode, approved.body).toBe(201);
  const { parts } = approved.json();
  expect(parts).toHaveLength(2);
  expect((await post("/api/tasks/" + parts[0].taskId + "/start", {})).statusCode).toBe(200);
  await eventually(() => expect(rig.built.tasks.get(parts[1].taskId)?.state).toBe("COMPLETED"));
  for (const part of parts) {
    await rig.built.orchestrator.waitForSettled(part.taskId);
    expect(runs(part.taskId)).toEqual([codex]);
  }
  const head = "task/" + parts[1].taskId;
  expect(git("show", head + ":part1.txt")).toBe("written by fake-codex");
  expect(git("show", head + ":part2.txt")).toBe("written by fake-codex");
});
