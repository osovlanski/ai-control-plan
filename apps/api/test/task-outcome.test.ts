/**
 * API 2.17: `GET /api/tasks/:id` under `tasks.read` serves `stage`, `pendingApprovals`,
 * `verification` and `webLink`, so the MCP `get_task` projects them instead of guessing.
 * Fake assistants only; secrets are minted by the code under test.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { credentialPath, readCredential, rotateNamedCredential } from "../src/auth/credential-file.js";
import { loadConfig, type ResolvedConfig } from "../src/config.js";
import { openDb, type Db } from "../src/db/index.js";
import { buildServer, type BuiltServer } from "../src/server.js";
import { reaches } from "./helpers/composer-cockpit.js";

const ORIGIN = "https://aos.example-tailnet.ts.net";

let home: string | undefined;
let db: Db | undefined;
let built: BuiltServer | undefined;
let config: ResolvedConfig;
afterEach(async () => {
  await built?.orchestrator.shutdown();
  await built?.app.close();
  db?.close();
  if (home) rmSync(home, { recursive: true, force: true });
  home = db = built = narrowSecret = undefined;
});

async function boot(opts: { harness: boolean; webOrigin?: boolean }): Promise<BuiltServer> {
  home = mkdtempSync(join(tmpdir(), "agent-plane-outcome-"));
  config = loadConfig({ AGENT_PLANE_HOME: home });
  config.assistants = { "fake-a": { provider: "fake" } };
  config.policy.approvalMode = "prompt-on-escalation";
  config.execution.harnessModes.single = opts.harness;
  config.mcp = { repos: {}, ...(opts.webOrigin === false ? {} : { webOrigin: ORIGIN }) };
  db = openDb(config.dbPath);
  built = buildServer({ config, db });
  built.registry.init();
  await built.registry.syncAll();
  await built.app.ready();
  return built;
}

const main = () => ({ authorization: `Bearer ${readCredential(credentialPath(config.dir)).secrets.at(-1)!.secret}` });
/** The narrow MCP credential: tasks.read, tasks.create, tasks.start only. */
let narrowSecret: string | undefined;
const narrow = () => ({ authorization: `Bearer ${(narrowSecret ??= rotateNamedCredential(config.dir, "mcp", 0).secret)}` });

async function detail(taskId: string, headers: Record<string, string>): Promise<Record<string, unknown>> {
  const res = await built!.app.inject({ method: "GET", url: `/api/tasks/${taskId}`, headers });
  expect(res.statusCode).toBe(200);
  return res.json() as Record<string, unknown>;
}

async function until<T>(read: () => Promise<T> | T, ok: (v: T) => boolean, ms = 5_000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = await read();
    if (ok(v)) return v;
    if (Date.now() - start > ms) throw new Error(`timed out; last ${JSON.stringify(v)}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

const start = async (taskId: string) =>
  expect((await built!.app.inject({ method: "POST", url: `/api/tasks/${taskId}/start`, headers: main(), payload: { assistantId: "fake-a" } })).statusCode).toBe(200);

describe("task read, API 2.17", () => {
  it("a new task: stage queued, no approvals, no verification, the Web link", async () => {
    await boot({ harness: true });
    const taskId = built!.tasks.create({ goal: "fresh" }).taskId;
    const t = await detail(taskId, narrow());
    expect(t).toMatchObject({
      stage: { value: "queued", rule: "no-run" },
      pendingApprovals: 0,
      verification: null,
      webLink: `${ORIGIN}/#/missions/${taskId}`,
    });
  });

  it("leaves webLink out when no Web origin is configured", async () => {
    await boot({ harness: true, webOrigin: false });
    const taskId = built!.tasks.create({ goal: "no origin" }).taskId;
    const t = await detail(taskId, main());
    expect(t).not.toHaveProperty("webLink");
    expect(t.pendingApprovals).toBe(0);
  });

  it("a Harness approval counts 1 to the narrow credential while pending, 0 once answered; verification then completes", async () => {
    await boot({ harness: true });
    const taskId = built!.tasks.create({ goal: "needs sign-off [FAKE:APPROVAL]" }).taskId;
    await start(taskId);
    const waiting = await until(() => detail(taskId, narrow()), (t) => t.pendingApprovals === 1);
    expect(waiting.stage).toEqual({ value: "needs-you", rule: "awaiting-approval" });
    const requestId = (db!.prepare("SELECT a.provider_request_id AS id FROM approvals a JOIN runs r ON r.id = a.session_id WHERE r.task_id = ?").get(taskId) as { id: string }).id;
    const done = reaches(built!, taskId, ["COMPLETED", "FAILED"]);
    await built!.orchestrator.respondApproval(taskId, requestId, true);
    expect(await done).toBe("COMPLETED");
    const t = await until(() => detail(taskId, narrow()), (x) => (x.stage as { value: string }).value === "done");
    expect(t.pendingApprovals).toBe(0);
    const session = db!.prepare("SELECT id FROM runs WHERE task_id = ? AND execution_request_id IS NOT NULL").get(taskId) as { id: string };
    const stored = db!.prepare("SELECT id, state, evaluation FROM verification_runs WHERE session_id = ?").get(session.id) as { id: string; state: string; evaluation: string };
    const evaluation = JSON.parse(stored.evaluation) as { passed: boolean; checks: unknown[] };
    expect(t.verification).toEqual({
      sessionId: session.id, verificationRunId: stored.id, runState: "completed", passed: evaluation.passed,
      checks: { passed: evaluation.checks.length, failed: 0, skipped: 0, blocked: 0 },
      // No repository, so the pre-verification checkpoint committed nothing (API 2.22).
      evidence: { testedSha: null, source: "unrecorded", freshness: "unknown", staleReasons: [], verifier: "none", basis: "plane-records" },
    });
  });

  it("a legacy run waiting on approval counts 1 and has no verification", async () => {
    await boot({ harness: false });
    const taskId = built!.tasks.create({ goal: "legacy sign-off [FAKE:APPROVAL]" }).taskId;
    await start(taskId);
    const t = await until(() => detail(taskId, narrow()), (x) => x.pendingApprovals === 1);
    expect(t.stage).toEqual({ value: "needs-you", rule: "awaiting-approval" });
    expect(t.verification).toBeNull();
    const run = db!.prepare("SELECT id FROM runs WHERE task_id = ?").get(taskId) as { id: string };
    const requestId = (JSON.parse((db!.prepare("SELECT payload FROM events WHERE run_id = ? AND type = 'approval.requested'").get(run.id) as { payload: string }).payload) as { requestId: string }).requestId;
    const done = reaches(built!, taskId, ["COMPLETED", "FAILED"]);
    await built!.orchestrator.respondApproval(taskId, requestId, true);
    expect(await done).toBe("COMPLETED");
    expect((await detail(taskId, narrow())).pendingApprovals).toBe(0);
  });

  it("counts checks by status, keeps the stored verdict, and reads a malformed evaluation as zero counts", async () => {
    await boot({ harness: true });
    const taskId = built!.tasks.create({ goal: "verify me" }).taskId;
    const done = reaches(built!, taskId, ["COMPLETED", "FAILED"]);
    await start(taskId);
    await done;
    await until(() => detail(taskId, main()), (x) => (x.verification as { runState?: string } | null)?.runState === "completed");
    const evaluation = {
      passed: false,
      checks: [
        { name: "a", kind: "test", required: true, summary: "ok", status: "passed", passed: true },
        { name: "b", kind: "test", required: true, summary: "no", status: "failed", passed: false },
        { name: "c", kind: "lint", required: false, summary: "skip", status: "skipped", passed: false },
        { name: "d", kind: "build", required: true, summary: "deps", status: "blocked", passed: false },
        { name: "e", kind: "test", required: true, summary: "legacy", passed: true },
      ],
    };
    db!.prepare("UPDATE verification_runs SET evaluation = ? WHERE session_id IN (SELECT id FROM runs WHERE task_id = ?)").run(JSON.stringify(evaluation), taskId);
    expect((await detail(taskId, narrow())).verification).toMatchObject({
      runState: "completed", passed: false, checks: { passed: 2, failed: 1, skipped: 1, blocked: 1 },
    });
    db!.prepare("UPDATE verification_runs SET evaluation = '{\"unexpected\":true}' WHERE session_id IN (SELECT id FROM runs WHERE task_id = ?)").run(taskId);
    expect((await detail(taskId, narrow())).verification).toMatchObject({
      runState: "completed", passed: null, checks: { passed: 0, failed: 0, skipped: 0, blocked: 0 },
    });
  });

  it("is additive: every pre-2.17 field is still served", async () => {
    await boot({ harness: false });
    const taskId = built!.tasks.create({ goal: "old client" }).taskId;
    const t = await detail(taskId, main());
    for (const k of ["id", "goal", "state", "envelope", "runs", "active", "resourceWait", "resourceClaim", "dispatches", "schedulerEvents", "schedulerEnabled", "intent"]) {
      expect(t).toHaveProperty(k);
    }
  });
});

/**
 * API 2.22 (ver-01): the verification names the commit it tested (the session's pre-verification
 * checkpoint) and turns stale when later plane records show another commit. Rows are seeded on a
 * real completed fake run; the read must never call a pass on an unknown revision `current`.
 */
describe("verification evidence, API 2.22", () => {
  const A = "a".repeat(40), B = "b".repeat(40), C = "c".repeat(40);

  async function verified(): Promise<{ taskId: string; sessionId: string }> {
    await boot({ harness: true });
    const taskId = built!.tasks.create({ goal: "verify a revision" }).taskId;
    const done = reaches(built!, taskId, ["COMPLETED", "FAILED"]);
    await start(taskId);
    await done;
    await until(() => detail(taskId, main()), (x) => (x.verification as { runState?: string } | null)?.runState === "completed");
    const sessionId = (db!.prepare("SELECT id FROM runs WHERE task_id = ? AND execution_request_id IS NOT NULL").get(taskId) as { id: string }).id;
    return { taskId, sessionId };
  }
  /** The tested revision: the session's pre-verification checkpoint, as the coordinator wrote it. */
  function testedAt(sessionId: string, sha: string | null): void {
    const n = db!.prepare("UPDATE checkpoints SET git_ref = ? WHERE session_id = ? AND reason = 'pre_verification'").run(sha, sessionId).changes;
    expect(n).toBe(1);
  }
  let seq = 0;
  function laterCheckpoint(taskId: string, sessionId: string | null, sha: string | null, reason = "periodic"): void {
    db!.prepare(`INSERT INTO checkpoints (id, task_id, run_id, session_id, envelope_snapshot, git_ref, diff_stat, reason, at)
      VALUES (?, ?, ?, ?, '{}', ?, NULL, ?, ?)`).run(`cp_later_${++seq}`, taskId, sessionId, sessionId, sha, reason, "2999-01-01T00:00:00.000Z");
  }
  const evidence = async (taskId: string) =>
    ((await detail(taskId, narrow())).verification as { evidence: Record<string, unknown> }).evidence;

  it("a pass at checkpoint A names A and is current", async () => {
    const { taskId, sessionId } = await verified();
    testedAt(sessionId, A);
    expect(await evidence(taskId)).toEqual({
      testedSha: A, source: "checkpoint", freshness: "current", staleReasons: [], verifier: "none", basis: "plane-records",
    });
  });

  it("a later checkpoint at another commit makes it stale (head_moved)", async () => {
    const { taskId, sessionId } = await verified();
    testedAt(sessionId, A);
    laterCheckpoint(taskId, null, B, "manual");
    expect(await evidence(taskId)).toMatchObject({ testedSha: A, freshness: "stale", staleReasons: ["head_moved"] });
  });

  it("a later checkpoint at the same commit, or one with no commit, keeps it current", async () => {
    const { taskId, sessionId } = await verified();
    testedAt(sessionId, A);
    laterCheckpoint(taskId, sessionId, A, "completion");
    laterCheckpoint(taskId, null, null, "manual");
    expect(await evidence(taskId)).toMatchObject({ testedSha: A, freshness: "current", staleReasons: [] });
  });

  it("a checkpoint written after the run was claimed is not the tested revision", async () => {
    const { taskId, sessionId } = await verified();
    testedAt(sessionId, A);
    // A second pre-verification checkpoint dated after the claim must not replace the tested commit.
    laterCheckpoint(taskId, sessionId, B, "pre_verification");
    expect(await evidence(taskId)).toMatchObject({ testedSha: A, freshness: "stale", staleReasons: ["head_moved"] });
  });

  it("no tested commit reads unrecorded and unknown, never current, even when later commits exist", async () => {
    const { taskId } = await verified();
    laterCheckpoint(taskId, null, B, "manual");
    expect(await evidence(taskId)).toEqual({
      testedSha: null, source: "unrecorded", freshness: "unknown", staleReasons: [], verifier: "none", basis: "plane-records",
    });
  });

  it("an autopilot acceptance or publication at another commit supersedes it", async () => {
    const { taskId, sessionId } = await verified();
    testedAt(sessionId, A);
    const at = "2999-01-01T00:00:00.000Z";
    db!.prepare(`INSERT INTO autopilot_attempts (id, item_id, attempt_no, reservation_id, reservation_sha, task_id, state, runtime_budget_ms, created_at, updated_at)
      VALUES ('att_1', 'ver-01-fixture', 1, 'res_1', ?, ?, 'closed', 60000, ?, ?)`).run(A, taskId, at, at);
    db!.prepare(`INSERT INTO acceptance_runs (id, attempt_id, run_no, sha, source_ref, state, started_at, ended_at)
      VALUES ('acc_1', 'att_1', 1, ?, 'origin/main', 'passed', ?, ?)`).run(A, at, at);
    // Acceptance at the tested commit does not supersede it.
    expect(await evidence(taskId)).toMatchObject({ freshness: "current", staleReasons: [] });
    db!.prepare(`INSERT INTO acceptance_runs (id, attempt_id, run_no, sha, source_ref, state, started_at, ended_at)
      VALUES ('acc_2', 'att_1', 2, ?, 'origin/main', 'failed', ?, ?)`).run(C, at, at);
    expect(await evidence(taskId)).toMatchObject({ freshness: "stale", staleReasons: ["superseded_by_acceptance"] });
    laterCheckpoint(taskId, null, B);
    expect(await evidence(taskId)).toMatchObject({ freshness: "stale", staleReasons: ["head_moved", "superseded_by_acceptance"] });
  });

  it("names worktree scripts as the verifier when the run's plan holds a project check", async () => {
    const { taskId, sessionId } = await verified();
    testedAt(sessionId, A);
    // Plan revisions are immutable, so read the plan the read sees and check the classifier on it.
    const plan = (db!.prepare(`SELECT p.plan FROM verification_runs vr JOIN verification_plan_revisions p ON p.id = vr.plan_revision_id
      WHERE vr.session_id = ?`).get(sessionId) as { plan: string }).plan;
    const { verificationEvidence } = await import("../src/modules/task-outcome.js");
    const withProject = JSON.stringify({ ...JSON.parse(plan), checks: [{ checkId: "project:test" }] });
    expect(verificationEvidence(db!, taskId, sessionId, null, withProject)).toMatchObject({ verifier: "worktree-scripts", testedSha: A });
    expect(verificationEvidence(db!, taskId, sessionId, null, "not json")).toMatchObject({ verifier: "none" });
  });
});
