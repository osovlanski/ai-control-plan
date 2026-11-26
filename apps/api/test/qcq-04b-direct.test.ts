/**
 * qcq-04b part 2b (review packet 2.4 table row 2, 2.4.1 step 2): a direct `POST /api/tasks/:id/start`
 * goes through the launch reservation, and the provider-entry commit re-resolves the account.
 * Enforcement on through the 2.12 seam (`config.accounts` set directly). Members spawn into a unit
 * the fake exit evidence reads, so an account claim is released by a strong proof (2.6.1).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AssistantId } from "@agent-plane/core";
import { credentialPath, readCredential } from "../src/auth/credential-file.js";
import { loadConfig, type ResolvedConfig } from "../src/config.js";
import { openDb, type Db } from "../src/db/index.js";
import { configureExitProofs, stopExitWatches } from "../src/modules/attempts.js";
import { FakeExitEvidence, setExitEvidence } from "../src/modules/exit-evidence.js";
import { buildServer, type BuiltServer } from "../src/server.js";

let home: string; let db: Db; let config: ResolvedConfig; let built: BuiltServer;
const A = "fake-a" as AssistantId; const B = "fake-b" as AssistantId;

async function boot(opts: { harness: boolean; enforce?: boolean }) {
  home = mkdtempSync(join(tmpdir(), "qcq-04b-direct-"));
  config = loadConfig({ AGENT_PLANE_HOME: home });
  config.assistants = { [A]: { provider: "fake" }, [B]: { provider: "fake" } };
  config.scheduler = { ...config.scheduler, enabled: true, resources: {} };
  config.execution.harnessModes.single = opts.harness;
  config.policy.approvalMode = "prompt-on-escalation"; // `[FAKE:APPROVAL]` holds a live provider until answered
  config.accounts = { enforce: opts.enforce ?? true, defaultLimit: null, maxInheritedKeys: 3,
    groups: { acct: { provider: "fake", limit: 1, members: [{ assistant: A, runAs: "plane" }, { assistant: B, runAs: "plane" }] } } };
  db = openDb(config.dbPath); built = buildServer({ config, db });
  built.registry.init(); await built.registry.syncAll();
  for (const id of [A, B]) Object.defineProperty(built.registry.adapter(id), "scopedSpawn", { value: true });
  setExitEvidence(db, new FakeExitEvidence());
  configureExitProofs(db, { watchMs: 5 });
}
afterEach(async () => {
  if (built) { await built.orchestrator.shutdown(); await built.app.close(); }
  if (db?.open) { stopExitWatches(db); db.close(); }
  if (home) rmSync(home, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const auth = () => ({ authorization: `Bearer ${readCredential(credentialPath(config.dir)).secrets[0]!.secret}` });
const start = (taskId: string, payload: Record<string, unknown> = {}) => built.app.inject({ method: "POST", url: `/api/tasks/${taskId}/start`, headers: auth(), payload });
const task = (goal: string) => built.tasks.create({ goal }).taskId;
type Attempt = { attempt_id: string; kind: string; state: string; dispatch_id: string | null; routing_decision_id: number | null; assistant_id: string | null; account_key: string | null; exit_proof: string | null; reason: string | null };
const attemptsOf = (taskId: string) => db.prepare("SELECT * FROM execution_attempts WHERE task_id = ? ORDER BY created_at, rowid").all(taskId) as Attempt[];
const claims = (taskId: string) => db.prepare("SELECT resource, dispatch_id, released_at FROM resource_claims WHERE task_id = ? ORDER BY claim_id").all(taskId) as { resource: string; dispatch_id: string | null; released_at: string | null }[];
const live = () => db.prepare("SELECT task_id FROM resource_claims WHERE resource = 'account:acct' AND released_at IS NULL").all() as { task_id: string }[];
const pendingApproval = (taskId: string) => db.prepare("SELECT a.provider_request_id AS id FROM approvals a JOIN runs r ON r.id = a.session_id WHERE r.task_id = ? AND a.state = 'pending'").get(taskId) as { id: string } | undefined;
async function until(what: () => boolean, label: string, ms = 3000) {
  const t0 = Date.now();
  while (!what()) { if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${label}`); await new Promise((r) => setTimeout(r, 5)); }
}

describe("a direct start through the launch reservation", () => {
  it("claims the account at R, and its attempt carries the session to a strong proof", async () => {
    await boot({ harness: true });
    const id = task("do the work");
    const res = await start(id, { assistantId: A });
    expect(res.statusCode, res.body).toBe(200);
    await until(() => built.tasks.get(id)?.state === "COMPLETED" && live().length === 0, "the run to finish and release");
    expect(attemptsOf(id)).toEqual([expect.objectContaining({ kind: "direct", state: "settled", exit_proof: "unscoped_exit", assistant_id: A, account_key: "account:acct", routing_decision_id: expect.any(Number) })]);
    expect(claims(id)).toEqual([expect.objectContaining({ resource: "account:acct", dispatch_id: null, released_at: expect.any(String) })]);
  });

  it("answers 202 queued on a full account, never FAILED, and the grant pass starts it on the confirmed route when the account frees", async () => {
    await boot({ harness: true });
    const first = task("hold the account [FAKE:APPROVAL]");
    expect((await start(first, { assistantId: A })).statusCode).toBe(200);
    await until(() => pendingApproval(first) !== undefined, "the first to wait on its approval");
    expect(live().map((c) => c.task_id)).toEqual([first]);

    const second = task("do the work");
    const res = await start(second, { assistantId: B, confirm: { assistantId: B } });
    expect(res.statusCode, res.body).toBe(202);
    expect(res.json()).toMatchObject({ queued: true, reason: "resource_wait", account: "account:acct", limit: 1, liveOwners: 1, assistantId: B, state: "WAITING_RESOURCE" });
    expect(built.tasks.get(second)?.state).toBe("WAITING_RESOURCE");
    const [queued] = attemptsOf(second);
    expect(queued).toMatchObject({ kind: "direct", state: "queued", dispatch_id: null, assistant_id: B, account_key: "account:acct", routing_decision_id: expect.any(Number) });
    expect(built.scheduler.condition(second)).toMatchObject({ state: "active", kind: "resource", resource: "account:acct" });
    expect(db.prepare("SELECT launch_plan_json FROM execution_attempts WHERE attempt_id = ?").get(queued!.attempt_id)).toEqual({ launch_plan_json: JSON.stringify({ confirm: { assistantId: B } }) });

    // The first finishes: its claim is released by the proof and the pass grants the queued start.
    await built.orchestrator.respondApproval(first, pendingApproval(first)!.id, true);
    await until(() => built.tasks.get(second)?.state === "COMPLETED" && live().length === 0, "the queued start to run and release");
    const [ran] = attemptsOf(second);
    expect(ran).toMatchObject({ attempt_id: queued!.attempt_id, kind: "direct", state: "settled", exit_proof: "unscoped_exit", assistant_id: B, routing_decision_id: queued!.routing_decision_id, dispatch_id: expect.any(String) });
    expect(db.prepare("SELECT assistant_id FROM runs WHERE task_id = ?").all(second)).toEqual([{ assistant_id: B }]);
    expect(built.scheduler.dispatches(second)).toEqual([expect.objectContaining({ dispatch_id: ran!.dispatch_id, routing_decision_id: queued!.routing_decision_id, phase: "started" })]);
  });

  it("refuses an account on the legacy path: 409, no provider call, the task needs the operator", async () => {
    await boot({ harness: false });
    const spy = vi.spyOn(built.registry.adapter(A), "start");
    const id = task("do the work");
    const res = await start(id, { assistantId: A });
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toMatchObject({ reason: "account_requires_harness", account: "account:acct", state: "WAITING_INPUT" });
    expect(built.tasks.get(id)).toMatchObject({ state: "WAITING_INPUT", pause_kind: "intervention_required" });
    expect(spy).not.toHaveBeenCalled();
    expect(attemptsOf(id)).toEqual([expect.objectContaining({ kind: "direct", state: "dropped", exit_proof: "never_entered" })]);
    expect(claims(id)).toEqual([]);
  });

  it("with enforcement off, a direct start reserves nothing: today's start", async () => {
    await boot({ harness: true, enforce: false });
    const id = task("do the work");
    expect((await start(id, { assistantId: A })).statusCode).toBe(200);
    await until(() => built.tasks.get(id)?.state === "COMPLETED", "the run");
    expect(attemptsOf(id)).toEqual([expect.objectContaining({ kind: "direct", account_key: null })]);
    expect(claims(id)).toEqual([]);
  });
});
