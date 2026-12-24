import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import type * as ModelSelectionModule from "../../api/src/modules/model-selection.js";
import type { CompositionPreview } from "../../web/src/api.js";
import { droppingProxy } from "./dropping-proxy.js";
import { bootComposedPlane, type ComposedPlane } from "./composed-plane.js";
import { aos, type Plane } from "./helpers.js";
import { WAIT_LIMIT_MS } from "../../../vitest.shared.js";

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
let composed: ComposedPlane | undefined;
let plane: Plane | undefined;

afterEach(async () => {
  k13.mode = undefined;
  await composed?.close();
  composed = undefined;
  plane = undefined;
});

async function boot() {
  composed = await bootComposedPlane();
  plane = composed.plane;
  return composed.repo;
}

function cli(...args: string[]) {
  const child = spawn(process.execPath, [BIN, ...args], {
    env: { ...process.env, AGENT_PLANE_HOME: plane!.home, AGENT_PLANE_WORKSPACE: "personal", AOS_API_URL: plane!.origin, AOS_CREDENTIAL_FILE: undefined },
    timeout: WAIT_LIMIT_MS,
  });
  let stdout = "", stderr = "";
  child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  const closed = once(child, "close").then(([code]) => ({ code, stdout, stderr }));
  return { child, closed, stdout: () => stdout };
}

it("runs on the agent lane from a reviewed default through a live approval to the final result", async () => {
  const repo = await boot();
  const proxy = await droppingProxy(plane!.origin);
  const run = cli("run", "Review the fixture [FAKE:APPROVAL]", "--repo", "fixture", "--run-as", "agent", "--api", proxy.origin);
  try {
    await vi.waitFor(() => expect(run.stdout()).toContain("Start this composition? [y/N]"), { timeout: WAIT_LIMIT_MS });
    const { id: taskId } = plane!.built.tasks.list()[0]!;
    expect(plane!.built.tasks.get(taskId)).toMatchObject({ state: "CREATED", repo_path: repo, run_as: "agent" });
    expect(run.stdout()).toContain("Assistant: fake\nModel: opus (default, no selection applied)");
    expect(run.stdout()).toContain("Permission: prompt-on-escalation\nProvisioning: isolated / full");
    expect(run.stdout()).toContain("Runtime cap: 30 min per run (time awaiting approval not counted)");
    const digest = run.stdout().match(/^Digest: (sha256:[a-f0-9]{64})$/m)?.[1];
    expect(digest).toBeDefined();

    run.child.stdin.write("y\n");
    await vi.waitFor(() => expect(run.stdout()).toContain("Approve [y], deny [n], or detach [d, default]?"), { timeout: WAIT_LIMIT_MS });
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
    proxy.drop();
    run.child.stdin.end("y\n");
    const result = await run.closed;
    expect(proxy.resumes).toHaveLength(1);
    expect(result.stdout.match(/ {2}approval\.requested {2}/g)).toHaveLength(1);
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
    await proxy.close();
  }
});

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
});

it("reattaches to a detached task and resumes after the approval stream is cut", async () => {
  await boot();
  const run = cli("run", "Review the fixture [FAKE:APPROVAL]", "--repo", "fixture", "--yes");
  run.child.stdin.end("d\n");
  const detached = await run.closed;
  expect(detached, detached.stderr).toMatchObject({ code: 0, stderr: "" });
  const { id } = plane!.built.tasks.list()[0]!;
  expect(detached.stdout).toContain(`Reattach with aos task attach ${id}`);
  expect(plane!.built.tasks.get(id)?.state).toBe("RUNNING");
  expect(plane!.db.prepare("SELECT decision FROM approvals").get()).toEqual({ decision: null });

  const proxy = await droppingProxy(plane!.origin);
  const attach = cli("task", "attach", id, "--api", proxy.origin);
  try {
    const prompt = "Approve [y], deny [n], or detach [d, default]?";
    await vi.waitFor(() => expect(attach.stdout()).toContain(prompt), { timeout: WAIT_LIMIT_MS });
    expect(attach.stdout()).toContain("Tool input:\nrm -rf ./dist");
    proxy.drop();
    attach.child.stdin.end("y\n");
    const result = await attach.closed;
    expect(result, result.stderr).toMatchObject({ code: 0, stderr: "" });
    expect(proxy.resumes).toHaveLength(1);
    expect(JSON.parse(proxy.resumes[0]!)).toEqual({ [plane!.db.prepare("SELECT id FROM runs").pluck().get() as string]: expect.any(Number) });
    expect(result.stdout.split(prompt)).toHaveLength(2);
    expect(result.stdout.match(/ {2}approval\.requested {2}/g)).toHaveLength(1);
    expect(result.stdout.match(/ {2}verification\.result {2}/g)).toHaveLength(1);
    expect(result.stdout).toContain(`Task ${id} · COMPLETED\nVerdict: passed`);
    expect(plane!.db.prepare("SELECT decision FROM approvals").get()).toEqual({ decision: "approved" });
    expect(plane!.db.prepare("SELECT COUNT(*) FROM runs").pluck().get()).toBe(1);
  } finally {
    attach.child.kill();
    await attach.closed;
    await proxy.close();
  }
});

it("leaves the task created on a blank confirmation", async () => {
  await boot();
  const run = cli("run", "Review the fixture", "--repo", "fixture");
  run.child.stdin.end("\n");
  const result = await run.closed;
  expect(result).toMatchObject({ code: 0, stderr: "" });
  expect(result.stdout).toContain("CREATED. Start declined.");
  expect(plane!.db.prepare("SELECT COUNT(*) AS count FROM runs").get()).toEqual({ count: 0 });
});

it("shows a shorter runtime, and an approval wait longer than it does not end the run (A4)", async () => {
  await boot();
  const run = cli("run", "Review the fixture [FAKE:APPROVAL]", "--repo", "fixture", "--max-runtime", "0.1", "--yes");
  try {
    await vi.waitFor(() => expect(run.stdout()).toContain("Approve [y], deny [n], or detach [d, default]?"), { timeout: WAIT_LIMIT_MS });
    expect(run.stdout()).toContain("Runtime cap: 6 s per run (time awaiting approval not counted)");
    const { id } = plane!.built.tasks.list()[0]!;
    expect(plane!.db.prepare("SELECT json_extract(policy, '$.timeout.hardMs') AS ms, json_extract(policy, '$.timeout.approvalWaitMs') AS wait FROM execution_requests WHERE task_id = ?").get(id))
      .toEqual({ ms: 6000, wait: 7_200_000 });
    await new Promise((r) => setTimeout(r, 7_000)); // past the 6 s cap, all of it awaiting the answer
    expect(plane!.db.prepare("SELECT session_state FROM runs WHERE task_id = ?").get(id)).toEqual({ session_state: "AWAITING_APPROVAL" });
    run.child.stdin.write("y\n");
    await plane!.built.orchestrator.waitForSettled(id);
    expect(plane!.built.tasks.get(id)?.state).toBe("COMPLETED");
    expect(plane!.db.prepare("SELECT state, decision FROM approvals").get()).toEqual({ state: "delivered", decision: "approved" });
    run.child.stdin.end();
    expect((await run.closed).stdout).toContain(`Task ${id} · COMPLETED`);
  } finally {
    run.child.kill();
    await run.closed;
  }
});

it("confirms the runtime override on task start and rejects attempts to raise the plane limit", async () => {
  const repo = await boot();
  const { taskId } = plane!.built.tasks.create({ goal: "Review the fixture", repoPath: repo });
  const task = (...args: string[]) => aos(plane!, [args[0]!, taskId, ...args.slice(1)], { group: "task" });
  expect((await task("compose")).out).toContain("Runtime cap: 30 min per run (time awaiting approval not counted)");
  expect(await task("start", "--max-runtime", "0")).toMatchObject({ code: 2, err: expect.stringContaining("positive number of minutes") });
  expect(await task("start", "--max-runtime", "31")).toMatchObject({ code: 1, err: expect.stringContaining("would raise the plane limit") });
  expect(plane!.built.tasks.get(taskId)?.state).toBe("CREATED");

  const started = await task("start", "--max-runtime", "5", "--model", "sonnet");
  expect(started.code, started.err).toBe(0);
  await plane!.built.orchestrator.waitForSettled(taskId);
  expect(plane!.db.prepare(`SELECT json_extract(e.policy, '$.timeout.hardMs') AS ms, r.model_requested AS model
    FROM execution_requests e JOIN runs r ON r.execution_request_id = e.id WHERE e.task_id = ?`).get(taskId))
    .toEqual({ ms: 300_000, model: "sonnet" });
});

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
});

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
});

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
});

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
});
