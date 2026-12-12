import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { assembleBundle, type BundleRequest } from "../../api/src/bundle-contract.js";
import type * as ModelSelectionModule from "../../api/src/modules/model-selection.js";
import { computeSnapshotDigest, REGISTRY_VERSION_HEADER } from "../../api/src/registry-contract.js";
import type { CompositionPreview } from "../../web/src/api.js";
import { aos, bootPlane, type Plane } from "./helpers.js";

// Control K13's result while the real router, composer and CLI carry its provenance.
const k13 = vi.hoisted(() => ({ mode: undefined as "shadow" | "applied" | undefined }));
vi.mock("../../api/src/modules/model-selection.js", async importOriginal => {
  const selection = await importOriginal<typeof ModelSelectionModule>();
  return {
    ...selection,
    recommendModel(...args: Parameters<typeof selection.recommendModel>) {
      const recommendation = selection.recommendModel(...args);
      const assistantId = args[3];
      if (!k13.mode || !assistantId) return recommendation;
      const selector = "haiku";
      const label = `${assistantId}/${selector}`;
      return {
        ...recommendation, mode: k13.mode, recommended: label,
        applied: k13.mode === "applied" ? { assistantId, selector, label } : undefined,
      };
    },
  };
});

const BIN = fileURLToPath(new URL("../bin/aos.mjs", import.meta.url));
const TOKEN = "FAKE-registry-not-real";
let root: string | undefined;
let plane: Plane | undefined;
let registry: ReturnType<typeof createServer> | undefined;

afterEach(async () => {
  k13.mode = undefined;
  await plane?.close();
  plane = undefined;
  if (registry) {
    registry.closeAllConnections();
    await new Promise<void>(resolve => registry!.close(() => resolve()));
    registry = undefined;
  }
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

async function boot() {
  root = mkdtempSync(join(tmpdir(), "aos-run-"));
  const repo = join(root, "repo with spaces");
  mkdirSync(repo);
  const profilesRoot = join(root, "profiles");
  mkdirSync(profilesRoot);
  chmodSync(profilesRoot, 0o2750);
  writeFileSync(join(repo, "README.md"), "Disposable CLI fixture\n");
  function git(...args: string[]) {
    execFileSync("git", ["-C", repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args]);
  }
  git("init", "-q");
  git("add", "README.md");
  git("commit", "-qm", "Initialize fixture");
  const tokenPath = join(root, "registry-token");
  writeFileSync(tokenPath, TOKEN, { mode: 0o600 });
  registry = createServer(async (req, res) => {
    const send = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(body));
    };
    if (req.headers.authorization !== `Bearer ${TOKEN}`) {
      send(401, { error: { code: "unauthenticated" } });
    } else if (req.method === "GET" && req.url === "/api/v1/registry/assets") {
      send(200, { schemaVersion: "1.0", snapshotDigest: computeSnapshotDigest([]), assets: [] }, { [REGISTRY_VERSION_HEADER]: "1.0" });
    } else if (req.method === "POST" && req.url === "/api/v1/registry/bundle") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const request = JSON.parse(Buffer.concat(chunks).toString()) as BundleRequest;
      send(200, assembleBundle({
        request, rendered: [{ relPath: "CLAUDE.md", content: "# Disposable fixture" }],
        compiler: { name: "fixture", version: "1.0.0" }, included: [], excluded: [],
      }));
    } else {
      send(404, { error: { code: "not_found" } });
    }
  });
  registry.listen(0, "127.0.0.1");
  await once(registry, "listening");
  const port = (registry.address() as AddressInfo).port;
  plane = await bootPlane(`
assistants:
  fake:
    provider: fake
    options:
      agentUser: true
      models: [{ id: opus }, { id: sonnet }, { id: haiku }]
repoAllowlist: [${JSON.stringify(repo)}]
mcp:
  repos: { fixture: ${JSON.stringify(repo)} }
execution:
  harnessModes: { single: true }
  agentUser:
    profilesRoot: ${JSON.stringify(profilesRoot)}
    worktreesRoot: ${JSON.stringify(join(root, "worktrees"))}
    closeSchedule: ${JSON.stringify(join(root, "windows"))}
policy:
  approvalMode: prompt-on-escalation
registry:
  cockpit:
    enabled: true
    baseUrl: http://127.0.0.1:${port}
    tokenPath: ${JSON.stringify(tokenPath)}
composer:
  enabled: true
  requireRevision: true
`);
  return repo;
}

function cli(...args: string[]) {
  const child = spawn(process.execPath, [BIN, ...args], {
    env: { ...process.env, AGENT_PLANE_HOME: plane!.home, AGENT_PLANE_WORKSPACE: "personal", AOS_API_URL: plane!.origin, AOS_CREDENTIAL_FILE: undefined },
    timeout: 45_000,
  });
  let stdout = "", stderr = "";
  child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  const closed = once(child, "close").then(([code]) => ({ code, stdout, stderr }));
  return { child, closed, stdout: () => stdout };
}

it("runs on the agent lane from a reviewed default through a live approval to the final result", async () => {
  const repo = await boot();
  const run = cli("run", "Review the fixture [FAKE:APPROVAL]", "--repo", "fixture", "--run-as", "agent");
  try {
    await vi.waitFor(() => expect(run.stdout()).toContain("Start this composition? [y/N]"), { timeout: 25_000 });
    const { id: taskId } = plane!.built.tasks.list()[0]!;
    expect(plane!.built.tasks.get(taskId)).toMatchObject({ state: "CREATED", repo_path: repo, run_as: "agent" });
    expect(run.stdout()).toContain("Assistant: fake\nModel: opus (default, no selection applied)");
    expect(run.stdout()).toContain("Permission: prompt-on-escalation\nProvisioning: isolated / full\nCaps: no cap");
    const digest = run.stdout().match(/^Digest: (sha256:[a-f0-9]{64})$/m)?.[1];
    expect(digest).toBeDefined();

    run.child.stdin.write("y\n");
    await vi.waitFor(() => expect(run.stdout()).toContain("Approve [y], deny [n], or detach [d, default]?"), { timeout: 25_000 });
    const requestId = run.stdout().match(/Approval required · (apr_\w+)/)?.[1];
    expect(requestId).toBeDefined();
    expect(run.stdout()).toContain("Tool input:\nrm -rf ./dist");
    expect(run.stdout()).toContain(`aos task approve ${taskId} --request ${requestId}`);
    expect(run.stdout()).toContain(`aos task deny ${taskId} --request ${requestId}`);

    const status = cli("task", "status", taskId);
    status.child.stdin.end();
    const pending = await status.closed;
    expect(pending).toMatchObject({ code: 0, stderr: "" });
    expect(pending.stdout).toContain("stage needs-you (awaiting-approval)");
    expect(pending.stdout).toMatch(/Pending approvals: 1\nLast event: .*guard\.decision.*provider requested an approval\nVerdict: unavailable/);
    run.child.stdin.end("y\n");
    const result = await run.closed;
    expect(result, result.stderr).toMatchObject({ code: 0, stderr: "" });
    expect(result.stdout).toMatch(/run\.started[\s\S]*approval\.requested[\s\S]*verification\.result/);
    expect(result.stdout).toMatch(new RegExp(`Task ${taskId} · COMPLETED\\nVerdict: passed\\nChecks: .*\\nRun: es_\\S+\\nTokens: 1200 in / 450 out\\nBranch: \\S+\\n$`));
    const history = await aos(plane!, ["composition", taskId, "--json"], { group: "task" });
    expect(JSON.parse(history.out).history.attempts).toEqual(expect.arrayContaining([
      expect.objectContaining({ outcome: "persisted", compositionDigest: digest }),
    ]));
  } finally {
    run.child.kill();
    await run.closed;
  }
}, 75_000);

it.each([
  { choice: "n", state: "FAILED", code: 1, decision: "denied" },
  { choice: "d", state: "RUNNING", code: 0, decision: null },
  { choice: "", state: "RUNNING", code: 0, decision: null },
])("keeps approval explicit under --yes (answer: '$choice')", async ({ choice, state, code, decision }) => {
  const repo = await boot();
  const run = cli("run", "Review the fixture [FAKE:APPROVAL]", "--repo", repo, "--assistant", "fake", "--model", "sonnet", "--yes");
  run.child.stdin.end(choice ? `${choice}\n` : undefined);
  const result = await run.closed;
  expect(result, result.stderr).toMatchObject({ code, stderr: "" });
  expect(result.stdout).toContain("Model: sonnet (pinned by you)");
  expect(result.stdout).toContain("Approval required");
  expect(result.stdout).not.toContain("Start this composition?");
  expect(result.stdout).toContain(`· ${state}\nVerdict:`);
  expect(plane!.db.prepare("SELECT decision FROM approvals").get()).toEqual({ decision });
}, 75_000);

it("leaves the task created on a blank confirmation", async () => {
  await boot();
  const run = cli("run", "Review the fixture", "--repo", "fixture");
  run.child.stdin.end("\n");
  const result = await run.closed;
  expect(result).toMatchObject({ code: 0, stderr: "" });
  expect(result.stdout).toContain("CREATED. Start declined.");
  expect(plane!.db.prepare("SELECT COUNT(*) AS count FROM runs").get()).toEqual({ count: 0 });
}, 75_000);

it("sends model overrides through all three staged commands and starts only the matching digest", async () => {
  const repo = await boot();
  const { taskId } = plane!.built.tasks.create({ goal: "Review the fixture", repoPath: repo });
  const writes: Array<{ method?: string; path: string; body: object }> = [];
  const task = (...args: string[]) => aos(plane!, [args[0]!, taskId, ...args.slice(1)], {
    group: "task",
    fetchImpl: (url, init) => {
      if (init?.method === "POST") writes.push({ method: "POST", path: new URL(String(url)).pathname, body: JSON.parse(String(init.body)) });
      return fetch(url, init);
    },
  });
  const defaultPreview = await task("compose", "--assistant", "fake", "--json");
  expect(defaultPreview.code, defaultPreview.err).toBe(0);
  const defaultDigest = (JSON.parse(defaultPreview.out) as CompositionPreview).compositionDigest;
  const selected = ["--assistant", "fake", "--model", "sonnet"];
  const route = await task("route", ...selected);
  expect(route.code, route.err).toBe(0);
  expect(route.out).toContain("Model: sonnet (pinned by you)");
  const digest = route.out.match(/^Digest: (sha256:[a-f0-9]{64})$/m)?.[1];
  expect(digest).toBeDefined();
  expect(digest).not.toBe(defaultDigest);
  expect((await task("compose", ...selected)).out).toContain(`Digest: ${digest}`);

  const refused = await task("start", ...selected, "--digest", defaultDigest!);
  expect(refused).toMatchObject({ code: 1, err: expect.stringContaining("route_changed") });
  expect(plane!.built.tasks.get(taskId)?.state).toBe("CREATED");
  const started = await task("start", ...selected, "--digest", digest!);
  expect(started.code, started.err).toBe(0);
  const base = `/api/tasks/${taskId}`;
  expect(writes.slice(1)).toEqual([
    { method: "POST", path: `${base}/route`, body: { assistantId: "fake", overrides: { harness_model: { model: "sonnet" } } } },
    ...Array.from({ length: 2 }, () => ({
      method: "POST", path: `${base}/compose`, body: { overrides: { harness_model: { assistantId: "fake", model: "sonnet" } } },
    })),
    ...[defaultDigest, digest].map(compositionDigest => ({
      method: "POST", path: `${base}/start`, body: {
        assistantId: "fake", idempotencyKey: expect.any(String), overrides: { harness_model: { model: "sonnet" } }, confirm: { compositionDigest },
      },
    })),
  ]);
  await plane!.built.orchestrator.waitForSettled(taskId);
  const status = await task("status");
  expect(status.out).toMatch(/COMPLETED · stage done \(terminal\)\nPending approvals: 0\nLast event: .*\nVerdict: passed/);
  expect(plane!.db.prepare("SELECT model_requested FROM runs WHERE task_id = ?").get(taskId)).toEqual({ model_requested: "sonnet" });
}, 75_000);

it.each([
  { source: "manifest default", selector: "opus", label: "default, no selection applied", shadow: false, pin: false },
  { source: "K13 shadow suggestion", selector: "opus", label: "default, no selection applied", shadow: true, pin: false },
  { source: "operator pin with a shadow suggestion", selector: "sonnet", label: "pinned by you", shadow: true, pin: true },
])("shows the model and its provenance in all five commands for $source", async ({ selector, label, shadow, pin }) => {
  const repo = await boot();
  if (shadow) k13.mode = "shadow";
  const goal = "Review the fixture";
  const { taskId } = plane!.built.tasks.create({
    goal, repoPath: repo, ...(pin ? { overrides: { model: selector } } : {}),
  });
  async function checkOutput(args: string[]) {
    const command = cli(...args);
    command.child.stdin.end();
    const result = await command.closed;
    expect(result, result.stderr).toMatchObject({ code: 0, stderr: "" });
    const lines = result.stdout.split("\n");
    const expected = [`Model: ${selector} (${label})`];
    if (shadow) expected.push("K13 suggests fake/haiku (shadow, not applied)");
    expect(lines.filter(line => /^(Model:|K13 suggests )/.test(line)), result.stdout).toEqual(expected);
    expect(result.stdout).not.toMatch(/recommended model/i);
    return result.stdout;
  }

  for (const command of ["route", "compose", "estimate"]) {
    await checkOutput(["task", command, taskId]);
  }
  const output = await checkOutput(["run", goal, "--repo", "fixture", "--yes", ...(pin ? ["--model", selector] : [])]);
  const runTaskId = /^Task (AG-\S+)$/m.exec(output)?.[1];
  expect(runTaskId, output).toBeDefined();
  expect(output).toContain(`Task ${runTaskId} · COMPLETED`);
  expect(plane!.db.prepare("SELECT model_requested, model_requested_source FROM runs WHERE task_id = ?").get(runTaskId)).toEqual({
    model_requested: selector, model_requested_source: pin ? "stage-override" : "revision",
  });
  k13.mode = undefined;
  const rerouted = await aos(plane!, ["route", runTaskId!], { group: "task" });
  expect(rerouted.code, rerouted.err).toBe(0);
  await checkOutput(["task", "status", runTaskId!]);
}, 75_000);

it("records an explicit pin even when it names the manifest default", async () => {
  await boot();
  const run = cli("run", "Review the fixture", "--repo", "fixture", "--model", "opus", "--yes");
  run.child.stdin.end();
  const result = await run.closed;
  expect(result, result.stderr).toMatchObject({ code: 0, stderr: "" });
  expect(result.stdout).toContain("Model: opus (pinned by you)");
  const { id } = plane!.built.tasks.list()[0]!;
  const status = await aos(plane!, ["status", id], { group: "task" });
  expect(status.code, status.err).toBe(0);
  expect(status.out).toContain("Model: opus (pinned by you)");
}, 75_000);

it("labels an applied K13 choice as applied", async () => {
  await boot();
  k13.mode = "applied";
  const run = cli("run", "Review the fixture", "--repo", "fixture", "--yes");
  run.child.stdin.end();
  const result = await run.closed;
  expect(result, result.stderr).toMatchObject({ code: 0, stderr: "" });
  expect(result.stdout).toContain("Model: haiku (K13 choice applied)");
  expect(result.stdout).not.toContain("K13 suggests");
  expect(plane!.db.prepare("SELECT model_requested, model_requested_source FROM runs").get()).toEqual({
    model_requested: "haiku", model_requested_source: "k13-applied",
  });
}, 75_000);
