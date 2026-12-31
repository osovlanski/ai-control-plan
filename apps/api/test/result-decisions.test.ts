/** API 2.81: the owner takes a finished result whose checks did not pass, or sends it back with what to fix. */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeAdapter } from "@agent-plane/adapters";
import { MCP_CREDENTIAL_CAPABILITIES } from "@agent-plane/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { atomicWriteCredential, credentialPath, readCredential } from "../src/auth/credential-file.js";
import type { ResolvedConfig } from "../src/config.js";
import { bootRig, type Rig } from "./helpers/composer-cockpit.js";

const ID = "personal-claude"; const OTHER = "second-claude";
const fake = { provider: "fake", options: { harness: "claude-code", models: [{ id: "opus" }] } };

let rig: Rig | undefined;
let started: Array<{ assistant: string; prompt: string; workdir: string; found: boolean }> = [];
beforeEach(() => {
  started = [];
  const start = FakeAdapter.prototype.start;
  vi.spyOn(FakeAdapter.prototype, "start").mockImplementation(function (this: FakeAdapter, ...args) {
    const { prompt, workdir } = args[0];
    started.push({ assistant: this.id, prompt, workdir, found: existsSync(join(workdir, "note-1.txt")) });
    writeFileSync(join(workdir, `note-${started.length}.txt`), "work\n");
    return start.apply(this, args);
  });
});
afterEach(async () => { vi.restoreAllMocks(); await rig?.built.orchestrator.shutdown(); await rig?.close(); rig = undefined; });

/** `checks`: whether the project's own tests fail once and then pass, or always fail. */
const boot = async (checks: "fail-once" | "fail", configure: (c: ResolvedConfig) => void = () => {}) => {
  rig = await bootRig({ enabled: false, assistants: { [ID]: fake, [OTHER]: fake } as unknown as ResolvedConfig["assistants"],
    configure: (c) => { c.execution.harnessModes.single = true; configure(c); } });
  const marker = JSON.stringify(join(rig.root, "ran-once"));
  writeFileSync(join(rig.repo, "checks.cjs"), checks === "fail" ? "process.exit(1)"
    : `const fs = require('fs'); if (!fs.existsSync(${marker})) { fs.writeFileSync(${marker}, ''); process.exit(1); }`);
  writeFileSync(join(rig.repo, "package.json"), JSON.stringify({ packageManager: "npm@10.0.0", scripts: { test: "node checks.cjs" } }));
  const git = (...args: string[]) => execFileSync("git", ["-C", rig!.repo, ...args]);
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  git("add", "-A"); git("commit", "-qm", "checks");
};
const call = async (method: "GET" | "POST", url: string, payload?: object) => {
  const res = await rig!.built.app.inject({ method, url, headers: rig!.auth(), ...(payload ? { payload } : {}) });
  return { status: res.statusCode, body: res.json() as { state: string; error?: string; resultDecisions?: Array<{ kind: string }>; generation: number } };
};
const settled = async (id: string) => {
  await expect.poll(() => rig!.built.tasks.get(id)!.state, { timeout: 25_000 }).toMatch(/^(COMPLETED|WAITING_INPUT|FAILED)$/);
  await rig!.built.orchestrator.waitForSettled(id);
};
/** A mission that finished with failed checks and waits for its owner. */
const waiting = async (goal = "Add one helper") => {
  const id = rig!.built.tasks.create({ goal, repoPath: rig!.repo }).taskId as string;
  expect((await call("POST", `/api/tasks/${id}/start`, { assistantId: ID })).status).toBeLessThan(300);
  await settled(id);
  expect(rig!.built.tasks.get(id)).toMatchObject({ state: "WAITING_INPUT", pause_kind: "verification_failed" });
  return { id, runId: runsOf(id).at(-1)!.id };
};
const runsOf = (id: string) => rig!.db.prepare("SELECT id, assistant_id AS assistant FROM runs WHERE task_id = ? ORDER BY rowid").all(id) as Array<{ id: string; assistant: string }>;
const detail = async (id: string) => (await call("GET", `/api/tasks/${id}`)).body;

describe("taking a result whose checks did not pass", () => {
  it("completes the mission, keeps the failed checks, and says that the owner took it", async () => {
    await boot("fail");
    const { id, runId } = await waiting();
    expect(await call("POST", `/api/tasks/${id}/result/accept`, { runId })).toEqual({ status: 200, body: { ok: true } });
    const after = await detail(id);
    expect(after).toMatchObject({ state: "COMPLETED", pause_kind: null, verification: { passed: false } });
    expect(after.resultDecisions).toEqual([{ runId, kind: "accepted", checks: "failed", at: expect.any(String) }]);
    expect(runsOf(id)).toHaveLength(1);
    // Once: a second press finds nothing that waits.
    expect(await call("POST", `/api/tasks/${id}/result/accept`, { runId })).toMatchObject({ status: 409, body: { reason: "no_result_waits" } });
  });

  it("releases what waited for it", async () => {
    await boot("fail");
    const { id, runId } = await waiting();
    const next = rig!.built.tasks.create({ goal: "Goes after it", repoPath: rig!.repo }).taskId as string;
    rig!.built.scheduler.attach(next, { kind: "dependency", dependsOn: [id], notBefore: "2000-01-01T00:00:00.000Z" } as never);
    await call("POST", `/api/tasks/${id}/result/accept`, { runId });
    await expect.poll(() => runsOf(next).length, { timeout: 10_000 }).toBe(1);
    await settled(next);
  });

  it("takes only the result that waits, and only the one that was read", async () => {
    await boot("fail");
    const { id, runId } = await waiting();
    const url = `/api/tasks/${id}/result/accept`;
    expect(await call("POST", url, { runId: "ses-another" })).toMatchObject({ status: 409, body: { reason: "result_changed" } });
    expect(await call("POST", url, {})).toMatchObject({ status: 400 });
    expect(await call("POST", url, { runId, force: true })).toMatchObject({ status: 400 });
    expect(await call("POST", "/api/tasks/none/result/accept", { runId })).toMatchObject({ status: 404 });
    // Every other pause has no result to take.
    for (const pause of ["limit", "harness_error", "comparison_pending", "handoff_requested", "intervention_required"]) {
      rig!.db.prepare("UPDATE tasks SET pause_kind = ? WHERE id = ?").run(pause, id);
      expect(await call("POST", url, { runId })).toMatchObject({ status: 409, body: { reason: "no_result_waits" } });
      expect(await call("POST", `/api/tasks/${id}/result/fix`, { runId, note: "x" })).toMatchObject({ status: 409, body: { reason: "no_result_waits" } });
    }
    expect((await detail(id)).resultDecisions).toBeUndefined();
  });
});

describe("asking for a fix", () => {
  it("continues the same work with the same agent, which is told what to fix and which checks failed", async () => {
    await boot("fail-once");
    const { id, runId } = await waiting();
    const res = await call("POST", `/api/tasks/${id}/result/fix`, { runId, note: "  Cover the empty list too.  " });
    expect(res).toMatchObject({ status: 200, body: { ok: true, wake: { outcome: "dispatched" } } });
    await settled(id);
    expect(rig!.built.tasks.get(id)!.state).toBe("COMPLETED");
    expect(runsOf(id).map((r) => r.assistant)).toEqual([ID, ID]);
    // The same worktree, with the first run's file in it.
    expect(started[1]).toMatchObject({ workdir: started[0]!.workdir, found: true });
    expect(started[1]!.prompt).toMatch(/Add one helper[^]*wants this fixed:\nCover the empty list too\.[^]*checks did not pass on it:[^]*npm run test[^]*Do not start over/);
    // Told once, not also as an older message.
    expect(started[1]!.prompt.match(/Cover the empty list too/g)).toHaveLength(1);
    expect((await detail(id)).resultDecisions).toEqual([{ runId, kind: "fix", note: "Cover the empty list too.", checks: "failed", at: expect.any(String) }]);
  });

  it("can be asked again, and a later run still knows the earlier fix", async () => {
    await boot("fail");
    const { id, runId } = await waiting();
    await call("POST", `/api/tasks/${id}/result/fix`, { runId, note: "First thing" });
    await expect.poll(() => runsOf(id).length).toBe(2);
    await settled(id);
    const second = runsOf(id).at(-1)!.id;
    expect(await call("POST", `/api/tasks/${id}/result/fix`, { runId, note: "Old result" })).toMatchObject({ status: 409, body: { reason: "result_changed" } });
    await call("POST", `/api/tasks/${id}/result/fix`, { runId: second, note: "Second thing" });
    await expect.poll(() => runsOf(id).length).toBe(3);
    await settled(id);
    expect(started[2]!.prompt).toMatch(/What the person wrote while the work was in progress[^]*1\. First thing[^]*wants this fixed:\nSecond thing/);
    expect(await call("POST", `/api/tasks/${id}/result/accept`, { runId: runsOf(id).at(-1)!.id })).toMatchObject({ status: 200 });
    expect((await detail(id)).resultDecisions!.map((d) => d.kind)).toEqual(["fix", "fix", "accepted"]);
  });

  it("needs words, and the scheduler that starts the next run", async () => {
    await boot("fail");
    const { id, runId } = await waiting();
    const url = `/api/tasks/${id}/result/fix`;
    for (const note of [undefined, "", "   ", 5]) expect(await call("POST", url, { runId, note })).toMatchObject({ status: 400 });
    expect(await call("POST", url, { runId, note: "x".repeat(16_385) })).toMatchObject({ status: 413 });
    rig!.config.scheduler!.enabled = false;
    expect(await call("POST", url, { runId, note: "Try again" })).toMatchObject({ status: 409, body: { reason: "scheduler_disabled" } });
    expect(rig!.built.tasks.get(id)).toMatchObject({ state: "WAITING_INPUT", pause_kind: "verification_failed" });
    expect((await detail(id)).resultDecisions).toBeUndefined();
  });
});

/** What the chat offers for a pause that has no result to take (`mission-decision.ts` on the web) is a step the plane takes. */
describe("the step that moves any other pause on", () => {
  const paused = async (pause: string, ran: boolean) => {
    if (ran) {
      const { id } = await waiting();
      rig!.db.prepare("UPDATE tasks SET pause_kind = ? WHERE id = ?").run(pause, id);
      return id;
    }
    const id = rig!.built.tasks.create({ goal: "Never ran", repoPath: rig!.repo }).taskId as string;
    rig!.db.prepare("UPDATE tasks SET state = 'WAITING_INPUT', pause_kind = ?, envelope = json_set(envelope, '$.status.state', 'WAITING_INPUT') WHERE id = ?").run(pause, id);
    return id;
  };
  it.each([["harness_error", true], ["no_candidate", false], ["window_replan", false], ["dependency_unchanged", false]] as const)("tries again after %s", async (pause, ran) => {
    await boot("fail");
    const id = await paused(pause, ran); const before = runsOf(id).length;
    const wait = await call("POST", `/api/tasks/${id}/wait`, { kind: "time", notBefore: new Date(Date.now() + 60_000).toISOString(), reason: "Started by its owner" });
    expect(wait.status, wait.body.error).toBe(200);
    expect((await call("POST", `/api/tasks/${id}/run-now`, { generation: wait.body.generation })).status).toBe(200);
    await expect.poll(() => runsOf(id).length).toBe(before + 1);
    await settled(id);
  });
  it.each([["handoff_requested", true], ["continuation_no_progress", true], ["intervention_required", true], ["dependency_failed", false]] as const)("goes on with an agent after %s", async (pause, ran) => {
    await boot("fail");
    const id = await paused(pause, ran); const before = runsOf(id).length;
    const res = await call("POST", `/api/tasks/${id}/handoff`, {});
    expect(res.status, res.body.error).toBe(200);
    await expect.poll(() => runsOf(id).length).toBe(before + 1);
    if (ran) expect(runsOf(id).at(-1)!.assistant).toBe(OTHER);
    await settled(id);
  });
});

it("is the owner's alone: a credential that may only create and start missions can do neither", async () => {
  await boot("fail");
  const { id, runId } = await waiting();
  const path = credentialPath(rig!.config.dir); const file = readCredential(path);
  const secret = randomBytes(32).toString("base64url");
  file.secrets.push({ kid: "k_FAKE", secret, capabilities: [...MCP_CREDENTIAL_CAPABILITIES], createdAt: new Date().toISOString(), notAfter: null });
  atomicWriteCredential(path, file);
  const headers = { authorization: `Bearer ${secret}` };
  for (const [route, payload] of [["accept", { runId }], ["fix", { runId, note: "Mine now" }]] as const) {
    const res = await rig!.built.app.inject({ method: "POST", url: `/api/tasks/${id}/result/${route}`, headers, payload });
    expect(res.statusCode).toBe(403);
  }
  await call("POST", `/api/tasks/${id}/result/accept`, { runId });
  const read = (await rig!.built.app.inject({ method: "GET", url: `/api/tasks/${id}`, headers })).json();
  expect(read.state).toBe("COMPLETED");
  expect(read).not.toHaveProperty("resultDecisions");
});
