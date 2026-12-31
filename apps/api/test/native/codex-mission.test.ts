// Only pnpm test:native:codex. No routing override, provider credentials or Git remote.
import type * as ChildProcesses from "node:child_process";
import { execFileSync, spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { CodexAdapter, codexSdkBinary } from "@agent-plane/adapters";
import type { NormalizedEvent } from "@agent-plane/core";
import { CodexAppServerProtocol } from "../../../../packages/adapters/src/codex-app-server-protocol.js";
import { bootstrap, edits, gate, runtimeEnv } from "../../../../packages/adapters/test/native/profile-host.js";
import { loopbackModel } from "../../../../packages/adapters/test/native/loopback-model.js";
import { rotateNamedCredential } from "../../src/auth/credential-file.js";
import { openDb } from "../../src/db/index.js";
import { buildServer, type BuiltServer } from "../../src/server.js";
import { bootRig, type Rig } from "../helpers/composer-cockpit.js";

vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof ChildProcesses>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

const profiled = "profiled-codex";
const sdk = "standard-codex";
const selector = "gpt-6.2-sol";
const models = ["gpt-6-luna", "gpt-6.2-sol", "gpt-6.3-astra"].map(id => ({ id, displayName: id }));

async function missionRig() {
  // Both logins appear available. The actual adapter must supply every other capability.
  const describe = CodexAdapter.prototype.describe;
  vi.spyOn(CodexAdapter.prototype, "describe").mockImplementation(async function (this: CodexAdapter) {
    const manifest = await describe.call(this);
    return { ...manifest, core: { ...manifest.core, auth: { state: "ok", account: "fixture" } } };
  });
  return bootRig({
    assistants: {
      [sdk]: { provider: "openai", options: { models } },
      [profiled]: { provider: "openai", options: { models, profiledCodex: true } },
    },
    requireRevision: true,
    configure: c => {
      c.policy.approvalMode = "prompt-on-escalation";
      c.composer.policy.permitAmbient = false;
      c.composer.policy.permitPartial = false;
      c.composer.assets.allowlist = [];
    },
    serverDeps: { modelCatalogSources: [] },
  });
}

async function closePlane(built: BuiltServer) {
  await built.orchestrator.shutdown();
  await built.app.close();
}

it.each(["verified", "verification failure", "cancel"])("Operator to native profiled Codex: %s", async mode => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "native-mission-")));
  const home = join(root, "home");
  const temp = join(root, "tmp");
  const env = runtimeEnv(home, temp);
  const children: ChildProcess[] = [];
  let rig: Rig | undefined;
  let model: Awaited<ReturnType<typeof loopbackModel>> | undefined;
  try {
    mkdirSync(home, { mode: 0o700 });
    mkdirSync(temp, { mode: 0o700 });
    vi.stubEnv("HOME", root);
    const rpc = vi.spyOn(CodexAppServerProtocol.prototype, "request");
    rig = await missionRig();
    const { built, repo, config, db } = rig;
    config.mcp.repos = { fixture: repo };
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.invalid");
    const source = `// ${randomUUID()}\nmodule.exports = (a, b) => a - b;\n`;
    writeFileSync(join(repo, "sum.cjs"), source);
    writeFileSync(join(repo, ".gitignore"), ".npm/\nmarker\nharness-check\n");
    writeFileSync(join(repo, "package.json"), JSON.stringify({
      name: "fixture", packageManager: "npm@10.0.0", scripts: { test: "node verify.cjs" },
    }));
    // Only the Harness runs this script. The negative case has an extra failing
    // project check even though the same native edit and model turn succeed.
    writeFileSync(join(repo, "verify.cjs"), [
      "require('./test.cjs');",
      "require('node:fs').writeFileSync('harness-check', process.cwd());",
      ...(mode === "verification failure" ? ["process.exitCode = 1;"] : []),
    ].join("\n"));
    git("add", ".");
    git("commit", "-qm", "reproduce subtraction bug");
    const base = git("rev-parse", "HEAD");

    // Complete one read before cancellation. Codex has not reported the pending tool request yet.
    const commands = mode === "cancel" ? [edits[0]!, gate] : [gate, gate, ...edits];
    model = await loopbackModel(commands);
    const url = model.url;
    const binary = codexSdkBinary();
    expect(execFileSync(binary, ["--version"], { cwd: repo, env, encoding: "utf8" }).trim()).toBe("codex-cli 0.179.0");
    const actual = await vi.importActual<typeof ChildProcesses>("node:child_process");
    let launchedIn: string | undefined;
    vi.mocked(spawn).mockImplementation((file: string, args: readonly string[], options: SpawnOptions) => {
      if (file !== "/usr/local/lib/aos/codex-profile") {
        if (file === binary) throw Error("unexpected unprofiled Codex launch");
        return actual.spawn(file, args, options);
      }
      expect(args).toEqual([]);
      launchedIn = String(options.cwd);
      expect(launchedIn).not.toBe(repo);
      const child = actual.spawn("/bin/bash", ["-c", bootstrap, "fixture", binary, url, "complete"], { ...options, env });
      children.push(child);
      return child;
    });

    const grant = (name: string, caps: string[]) => ({
      authorization: `Bearer ${rotateNamedCredential(config.dir, name, 0, caps).secret}`,
    });
    const reader = grant("reader", ["tasks.read", "sessions.read", "events.read", "routing.read"]);
    const writer = grant("writer", ["tasks.create", "tasks.start", "tasks.cancel"]);
    const reviewer = grant("reviewer", ["approvals.respond"]);
    const post = (path: string, payload: object, headers = writer) => built.app.inject({ method: "POST", url: path, payload, headers });
    const get = async (path: string, server = built) => {
      const response = await server.app.inject({ url: path, headers: reader });
      expect(response.statusCode).toBe(200);
      return response.json();
    };
    const intake = {
      repo: "fixture", goal: "Fix the subtraction typo in sum.cjs and add a regression test",
      propose: true, idempotencyKey: "FAKE-intake-not-real",
    };
    expect((await post("/api/tasks", intake, reader)).statusCode).toBe(403);
    const created = await post("/api/tasks", intake);
    expect(created.statusCode, created.body).toBe(201);
    const { taskId, proposal } = created.json();
    expect(proposal).toMatchObject({ assistantId: profiled, compositionDigest: expect.stringMatching(/^sha256:/) });
    expect((await post("/api/tasks", intake)).json()).toMatchObject({ taskId, replayed: true });
    expect(children).toHaveLength(0);
    const task = "/api/tasks/" + taskId;
    // The Operator keeps this as one task. Confirm the proposal it actually issued.
    expect(await get(task + "/plan")).toMatchObject({ blockedBy: "not_splittable", parts: [] });
    const start = {
      confirm: { assistantId: proposal.assistantId, compositionDigest: proposal.compositionDigest },
      idempotencyKey: "FAKE-start-not-real",
    };
    const launched = await post(task + "/start", start);
    expect(launched.statusCode, launched.body).toBe(200);
    const { runId } = launched.json();
    const session = "/api/sessions/" + runId;
    const row = built.tasks.get(taskId)!;
    expect(row).toMatchObject({ run_as: null, base_ref: base });
    const worktree = row.worktree_path!;
    const marker = join(worktree, "marker");
    const pending = async (index: number) => {
      await expect.poll(async () => (await get(session)).approvals[index]?.state).toBe("pending");
      const current = await get(session);
      expect(current.sessionState).toBe("AWAITING_APPROVAL");
      expect(launchedIn).toBe(worktree);
      expect(git("-C", worktree, "rev-parse", "HEAD")).toBe(base);
      expect(existsSync(marker)).toBe(false);
      return current.approvals[index].providerRequestId as string;
    };
    const first = await pending(0);
    if (mode === "cancel") {
      expect((await post(task + "/cancel", {})).statusCode).toBe(200);
    } else {
      const deny = { kind: "approval", requestId: first, approved: false };
      expect((await post(task + "/input", deny, writer)).statusCode).toBe(403);
      expect((await post(task + "/input", deny, reviewer)).statusCode).toBe(200);
      const second = await pending(1);
      expect(second).not.toBe(first);
      expect((await post(task + "/input", { kind: "approval", requestId: second, approved: true }, reviewer)).statusCode).toBe(200);
    }
    const state = await built.orchestrator.waitForSettled(taskId);
    expect(children).toHaveLength(1);
    const child = children[0]!;
    await expect.poll(() => child.exitCode !== null || child.signalCode !== null).toBe(true);
    expect(existsSync(join(config.dir, "profiles", runId))).toBe(false);
    const events: NormalizedEvent[] = await get(task + "/events");
    const event = (type: string) => events.find(e => e.type === type);
    const verified = event("provisioning.verified")!;
    expect(verified.payload).toMatchObject({
      harness: "codex", fidelity: "full", compositionRevisionId: expect.any(String),
    });
    const digest = verified.payload!.profileDigest;
    expect(digest).toEqual(expect.any(String));
    expect(rpc.mock.calls.find(([method]) => method === "thread/start")?.[1]).toMatchObject({
      cwd: worktree, model: selector, approvalPolicy: "on-request",
    });
    const started = event("run.started")?.payload;
    expect(started).toMatchObject({
      providerSessionRef: expect.any(String), profileEvidence: { profileDigest: digest, ok: true },
    });
    expect(event("provisioning.disposed")?.payload).toMatchObject({ profileDigest: digest, removed: true });
    expect(git("rev-parse", "HEAD")).toBe(base);
    expect(git("status", "--porcelain")).toBe("");
    expect(git("remote")).toBe("");
    expect(db.prepare("SELECT count(*) AS n FROM autopilot_publications").get()).toEqual({ n: 0 });
    if (mode === "cancel") {
      expect(state).toBe("CANCELLED");
      expect(existsSync(marker)).toBe(false);
      const cancelled = await get(session);
      expect(cancelled).toMatchObject({
        sessionState: "CANCELLED", approvals: [{ state: "expired", providerRequestId: first }],
      });
      expect(git("rev-parse", "task/" + taskId)).toBe(base);
      expect(event("verification.result")).toBeUndefined();
      expect(model.count()).toBe(2);
      expect(events.filter(e => e.type === "usage.updated" && e.payload?.scope === "run").map(e => e.payload?.inputTokens)).toContain(5);
      expect(cancelled.result.usage).toMatchObject({ inputTokens: 5, outputTokens: 3, accounting: "cumulative" });
      return;
    }

    expect(readFileSync(marker, "utf8")).toBe("approved\n");
    expect(readFileSync(join(worktree, "harness-check"), "utf8")).toBe(worktree);
    expect(model.count()).toBe(commands.length + 1);
    const sessionData = await get(session);
    expect(sessionData.approvals).toMatchObject([
      { state: "delivered", decision: "denied", providerRequestId: first },
      { state: "delivered", decision: "approved", remembered: false },
    ]);
    const passed = mode === "verified";
    expect(event("run.ended")?.payload).toMatchObject({ ok: true });
    expect(event("verification.result")?.payload).toMatchObject({ passed });
    expect(sessionData.result.verification.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ checkId: "project:test", status: passed ? "passed" : "failed" }),
    ]));
    if (!passed) {
      expect(state).toBe("WAITING_INPUT");
      expect(built.tasks.get(taskId)?.pause_kind).toBe("verification_failed");
      expect((await get(task)).verification.passed).toBe(false);
      return;
    }
    expect(state).toBe("COMPLETED");
    // The stand-in model reports 5 in and 3 out for each request, and the run counts all of them.
    expect(sessionData.result.usage).toMatchObject({ inputTokens: 5 * model.count(), outputTokens: 3 * model.count(), accounting: "cumulative" });
    const sha = git("rev-parse", "task/" + taskId);
    expect(git("rev-parse", sha + "^")).toBe(base);
    expect(git("diff", "--name-only", base, sha)).toBe("sum.cjs\ntest.cjs");
    expect(git("show", sha + ":sum.cjs")).toBe(source.replace("a - b", "a + b").trim());
    expect(git("show", sha + ":test.cjs")).toBe("require('node:assert/strict').equal(require('./sum.cjs')(4, 3), 7);");
    const outputs = events.filter(e => e.type === "tool.completed").map(e => e.payload?.output);
    expect(outputs).toEqual(expect.arrayContaining([
      expect.stringContaining(source.trim()), expect.stringContaining(git("show", sha + ":sum.cjs")),
      expect.stringContaining(git("show", sha + ":test.cjs")),
    ]));
    expect((await post(task + "/start", start)).json()).toMatchObject({ runId, replayed: true });
    expect(git("rev-parse", "task/" + taskId)).toBe(sha);

    await closePlane(built);
    if (db.open) db.close();
    const reopened = openDb(config.dbPath);
    const fresh = buildServer({ config, db: reopened, modelCatalogSources: [] });
    try {
      fresh.registry.init();
      await fresh.app.ready();
      const result = await get(task, fresh);
      expect(result.runs).toHaveLength(1);
      expect(result).toMatchObject({
        state,
        runs: [{
          id: runId, assistant_id: profiled, compositionRevisionId: verified.payload!.compositionRevisionId,
          modelIdentity: {
            requestedSelector: selector, requestedSource: "task-size",
            resolvedModelId: null, resolvedSource: "unknown", reportedEffort: null, reportedEffortSource: "unknown",
          },
        }],
        verification: { passed: true, runState: "completed", evidence: { testedSha: sha, freshness: "current" } },
      });
      const restored = await get(session, fresh);
      expect(restored.approvals).toEqual(sessionData.approvals);
      expect(restored).toMatchObject({
        sessionState: "COMPLETED", providerStartAcked: true, providerSessionRef: started?.providerSessionRef,
        request: { policy: { approval: { mode: "prompt-on-escalation" } } },
        result: { verification: sessionData.result.verification },
      });
      expect(await get(task + "/events", fresh)).toEqual(events);
      const [route] = await get(task + "/routing", fresh);
      expect(route.chosen).toBe(profiled);
      expect(route.explanation.ruleFired).toBe(proposal.ruleFired);
      expect(route.explanation.taskSize).toMatchObject({ selector, size: "normal" });
      expect(route.explanation.modelRecommendation.effortPlan.choices).toContainEqual(
        expect.objectContaining({ assistantId: profiled, effort: "medium" }),
      );
      expect(route.explanation.candidates).toEqual(expect.arrayContaining([
        expect.objectContaining({ assistantId: profiled, passedFilters: true }),
        expect.objectContaining({
          assistantId: sdk, passedFilters: false,
          filterFailures: expect.arrayContaining([expect.stringContaining("prompt-on-escalation"), expect.stringContaining("partial")]),
        }),
      ]));
      expect(model.count()).toBe(commands.length + 1);
      expect(children).toHaveLength(1);
    } finally {
      await closePlane(fresh);
      if (reopened.open) reopened.close();
    }
  } finally {
    try {
      if (rig?.db.open) await rig.built.orchestrator.shutdown();
      await rig?.close();
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      for (const child of children) {
        if (child.exitCode !== null || child.signalCode !== null) continue;
        const exited = once(child, "exit");
        child.kill("SIGKILL");
        await exited;
      }
      await model?.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
});
