/**
 * What a usage-limit hit does to an owner task (external-ideas plan A5, deciding item B3).
 *
 * Tests only: this pins current behaviour of `Orchestrator.failoverTask`, `Scheduler.parkQuota` and
 * `Scheduler.parkSameAssistant`, and changes none of it. The question is what an `@mention` task
 * does when its one named agent hits a limit: park, fail over, or refuse.
 *
 * An `@mention` becomes `intent.overrides.assistantId` (chat Send phase 3). The agent lane is a task
 * with `runAs: "agent"`; only an adapter that declares `options.agentUser` can launch there (fake-claude
 * stands in for Claude, fake-codex for Codex). The fake provider hits its limit on `[FAKE:LIMIT]` once
 * and reports a reset an hour away.
 *
 * Not repeated here: an Autopilot-owned task on the agent lane is `unattended()`, so its quota yield takes
 * `parkSameAssistant` (a timed wait on the same assistant); `autopilot-dispatch.test.ts` drives that.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AssistantId } from "@agent-plane/core";
import { AGENT_USER_DEFAULTS, loadConfig, type ResolvedConfig } from "../src/config.js";
import { openDb, type Db } from "../src/db/index.js";
import { buildServer, type BuiltServer } from "../src/server.js";

const A = "fake-a" as AssistantId, B = "fake-b" as AssistantId;
const CLAUDE = "fake-claude" as AssistantId, CODEX = "fake-codex" as AssistantId;
let root: string, repo: string;
let built: BuiltServer, db: Db, config: ResolvedConfig;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "limit-owner-"));
  repo = join(root, "repo");
  mkdirSync(repo);
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "x" }));
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { stdio: "pipe" });
  git("init", "-q"); git("add", "."); git("commit", "-q", "-m", "init");
});
afterEach(async () => {
  if (built && db?.open) { await built.orchestrator.shutdown(); await built.app.close(); if (db.open) db.close(); }
  rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

async function boot(lane: "plane" | "agent") {
  config = loadConfig({ AGENT_PLANE_HOME: join(root, "plane") });
  config.repoAllowlist = [repo];
  config.policy.approvalMode = "auto-approve";
  config.execution.harnessModes.single = true;
  if (lane === "agent") {
    const tree = join(root, "aos");
    mkdirSync(join(tree, "worktrees"), { recursive: true });
    mkdirSync(join(tree, "profiles"), { recursive: true });
    config.execution.agentUser = { ...AGENT_USER_DEFAULTS, closeSchedule: join(config.dir, "test-close-windows"), profilesRoot: join(tree, "profiles"), worktreesRoot: join(tree, "worktrees") };
    config.assistants = { [CLAUDE]: { provider: "fake", options: { agentUser: true } }, [CODEX]: { provider: "fake" } };
  } else {
    config.assistants = { [A]: { provider: "fake" }, [B]: { provider: "fake" } };
  }
  db = openDb(config.dbPath);
  built = buildServer({ config, db });
  built.registry.init(); await built.registry.syncAll();
  await built.app.ready();
}

const row = (id: string) => db.prepare("SELECT state, pause_kind FROM tasks WHERE id = ?").get(id) as { state: string; pause_kind: string | null };
const SETTLED = ["WAITING_RESOURCE", "WAITING_INPUT", "COMPLETED", "FAILED", "CANCELLED"];
async function settle(id: string) {
  await vi.waitFor(() => expect(SETTLED).toContain(row(id).state), { timeout: 10_000 });
  // One more beat: a handoff passes through HANDING_OFF/RUNNING before it is settled.
  await new Promise((r) => setTimeout(r, 100));
  await vi.waitFor(() => expect(SETTLED).toContain(row(id).state), { timeout: 10_000 });
  return { ...row(id), wait: built.scheduler.condition(id), runs: db.prepare("SELECT assistant_id FROM runs WHERE task_id = ? ORDER BY started_at, rowid").all(id).map((r) => (r as { assistant_id: string }).assistant_id) };
}

/** The wait a limit hit parks the task on: a quota wait, anchored to a checkpoint, until the provider's reset. */
const parkedOnQuota = (on: AssistantId) => ({
  state: "WAITING_RESOURCE", pause_kind: null,
  wait: expect.objectContaining({
    kind: "quota", state: "active", createdBy: "failover", autoWakes: 0, checkpointId: expect.any(String),
    blockers: expect.arrayContaining([expect.objectContaining({ assistantId: on, kind: "provider-reset", resetProvenance: "provider-reported" })]),
  }),
  runs: [on],
});

/**
 * The reset passes. A quota wait wakes on a fresh observation, not on the clock: the provider reports the
 * window reset (a newer snapshot for the same account and bucket) and the cooldown is gone.
 */
async function resetAndWake(id: string, assistant: AssistantId) {
  const starts = vi.spyOn(built.registry.adapter(assistant), "start");
  db.prepare("INSERT INTO quota_snapshots(assistant_id,window,used_percent,source,observed_at,account) VALUES(?,?,?,?,?,?)")
    .run(assistant, "5h", 5, "runtime-probe", new Date(Date.now() + 1000).toISOString(), "fake");
  built.cooldowns.clear(assistant);
  await built.scheduler.runNow(id);
  return starts;
}

describe("plane lane, two assistants (A hits its limit)", () => {
  it("no override: fails over to B, which finishes the task", async () => {
    await boot("plane");
    const id = built.tasks.create({ goal: "work [FAKE:LIMIT]" }).taskId;
    built.tasks.transition(id, "ROUTING");
    await built.orchestrator.startTask(id, A);
    expect(await settle(id)).toMatchObject({ state: "COMPLETED", pause_kind: null, runs: [A, B] });
    expect(db.prepare("SELECT trigger FROM handoffs WHERE task_id = ?").all(id)).toEqual([{ trigger: "quota" }]);
  });

  it("an @mention of A (overrides.assistantId = A): no failover to B; parks on A's reset, then resumes on A", async () => {
    await boot("plane");
    const id = built.tasks.create({ goal: "work [FAKE:LIMIT]", overrides: { assistantId: A } }).taskId;
    built.tasks.transition(id, "ROUTING");
    await built.orchestrator.startTask(id, A);
    expect(await settle(id)).toEqual(parkedOnQuota(A));
    expect(db.prepare("SELECT to_run_id FROM handoffs WHERE task_id = ? AND to_run_id IS NOT NULL").all(id)).toEqual([]);
    const startB = vi.spyOn(built.registry.adapter(B), "start");
    const startA = await resetAndWake(id, A);
    await vi.waitFor(() => expect(row(id).state).toBe("COMPLETED"), { timeout: 10_000 });
    expect(startA).toHaveBeenCalledTimes(1);
    expect(startB).not.toHaveBeenCalled();
  });
});

describe("agent lane, only the Claude stand-in can launch as the agent user", () => {
  // An owner task is not Autopilot's: `unattended()` is false, so `parkSameAssistant` is not used.
  // The failover still has no other candidate, and the task takes the ordinary quota park on Claude.
  for (const override of [undefined, CLAUDE]) {
    it(`owner task, ${override ? "@mention of Claude" : "no mention"}: no failover; parks on Claude's reset, then resumes on Claude`, async () => {
      await boot("agent");
      const id = built.tasks.create({ goal: "work [FAKE:LIMIT]", repoPath: repo, runAs: "agent", ...(override ? { overrides: { assistantId: override } } : {}) }).taskId;
      built.tasks.transition(id, "ROUTING");
      await built.orchestrator.startTask(id, CLAUDE);
      expect(await settle(id)).toEqual(parkedOnQuota(CLAUDE));
      expect(db.prepare("SELECT to_run_id FROM handoffs WHERE task_id = ? AND to_run_id IS NOT NULL").all(id)).toEqual([]);
      const startCodex = vi.spyOn(built.registry.adapter(CODEX), "start");
      const startClaude = await resetAndWake(id, CLAUDE);
      await vi.waitFor(() => expect(row(id).state).toBe("COMPLETED"), { timeout: 10_000 });
      expect(startClaude).toHaveBeenCalledTimes(1);
      expect(startCodex).not.toHaveBeenCalled();
    });
  }

  it("an @mention of the assistant that cannot launch as the agent user chooses nobody, and Claude is not put in its place", async () => {
    await boot("agent");
    const id = built.tasks.create({ goal: "work", repoPath: repo, runAs: "agent", overrides: { assistantId: CODEX } }).taskId;
    const { explanation } = built.orchestrator.routeTask(id, "intake");
    expect(explanation.chosen).toBeUndefined();
    const reasons = explanation.candidates.flatMap((c) => c.filterFailures).join(" | ");
    expect(reasons).toContain("cannot launch as the agent user");
    // Claude is not substituted for the mention.
    expect(explanation.chosen).toBeUndefined();
  });
});
