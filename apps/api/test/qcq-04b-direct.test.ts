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
import { AttemptStore, HELD_LAUNCH_MS, configureExitProofs, stopExitWatches } from "../src/modules/attempts.js";
import { FakeExitEvidence, setExitEvidence } from "../src/modules/exit-evidence.js";
import { buildServer, type BuiltServer } from "../src/server.js";
import { expectCancelledSession } from "./helpers/cancelled-session.js";

let home: string; let db: Db; let config: ResolvedConfig; let built: BuiltServer;
const A = "fake-a" as AssistantId; const B = "fake-b" as AssistantId;

async function boot(opts: { harness: boolean; enforce?: boolean; sched?: boolean; limit?: number }) {
  home = mkdtempSync(join(tmpdir(), "qcq-04b-direct-"));
  config = loadConfig({ AGENT_PLANE_HOME: home });
  config.assistants = { [A]: { provider: "fake" }, [B]: { provider: "fake" } };
  config.scheduler = { ...config.scheduler, enabled: opts.sched ?? true, resources: {} };
  config.execution.harnessModes.single = opts.harness;
  config.policy.approvalMode = "prompt-on-escalation"; // `[FAKE:APPROVAL]` holds a live provider until answered
  config.accounts = { enforce: opts.enforce ?? true, defaultLimit: null, maxInheritedKeys: 3,
    groups: { acct: { provider: "fake", limit: opts.limit ?? 1, members: [{ assistant: A, runAs: "plane" }, { assistant: B, runAs: "plane" }] } } };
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

const holdFirst = async () => {
  const first = task("hold the account [FAKE:APPROVAL]");
  expect((await start(first, { assistantId: A })).statusCode).toBe(200);
  await until(() => pendingApproval(first) !== undefined, "the first to hold the account");
  return first;
};
const releaseFirst = (first: string) => built.orchestrator.respondApproval(first, pendingApproval(first)!.id, true);

describe("a queued direct start (PR #300 review)", () => {
  it("cancel while queued drops the attempt, and the start never launches once the account frees", async () => {
    await boot({ harness: true });
    const first = await holdFirst();
    const second = task("do the work");
    expect((await start(second, { assistantId: B })).statusCode).toBe(202);
    const spy = vi.spyOn(built.registry.adapter(B), "start");
    const c = await built.app.inject({ method: "POST", url: `/api/tasks/${second}/cancel`, headers: auth() });
    expect(c.statusCode, c.body).toBeLessThan(300);
    await until(() => attemptsOf(second)[0]?.state === "dropped", "the queued attempt to drop");
    await releaseFirst(first);
    await until(() => built.tasks.get(first)?.state === "COMPLETED" && live().length === 0, "the first to finish");
    await new Promise((r) => setTimeout(r, 100));
    expect(built.tasks.get(second)?.state).toBe("CANCELLED");
    expect(spy).not.toHaveBeenCalled();
    expect(claims(second)).toEqual([]);
  });

  it("a retry with the same idempotencyKey answers the same 202 and writes no second attempt", async () => {
    await boot({ harness: true });
    await holdFirst();
    const second = task("do the work");
    const key = "FAKE-start-queued-0001-not-real";
    const r1 = await start(second, { assistantId: B, idempotencyKey: key });
    const r2 = await start(second, { assistantId: B, idempotencyKey: key });
    expect(r1.statusCode).toBe(202);
    expect(r1.json()).toMatchObject({ queued: true, replayed: false });
    expect(r2.statusCode).toBe(202);
    expect(r2.json()).toMatchObject({ queued: true, replayed: true });
    expect(attemptsOf(second)).toHaveLength(1);
  });

  it("two concurrent starts on a limit-1 account: one runs, one queues, one live claim", async () => {
    await boot({ harness: true });
    const t1 = task("hold [FAKE:APPROVAL]"); const t2 = task("hold [FAKE:APPROVAL]");
    const [r1, r2] = await Promise.all([start(t1, { assistantId: A }), start(t2, { assistantId: B })]);
    expect([r1.statusCode, r2.statusCode].sort()).toEqual([200, 202]);
    const [holder, waiter] = r1.statusCode === 200 ? [t1, t2] : [t2, t1];
    await until(() => pendingApproval(holder) !== undefined, "the holder to pause for approval");
    expect(live().map(c => c.task_id)).toEqual([holder]);
    expect(built.tasks.get(waiter)?.state).toBe("WAITING_RESOURCE");

    // Releasing the holder first would grant the other approval-blocked start during shutdown.
    await built.orchestrator.cancelTask(waiter);
    await built.orchestrator.cancelTask(holder);
    await expectCancelledSession(db, holder);
    await until(() => live().length === 0, "the holder to release the account");
    expect(attemptsOf(waiter)).toMatchObject([{ state: "dropped" }]);
  });

  it("a held direct start whose launch throws is FAILED and releases its claim", async () => {
    await boot({ harness: true });
    vi.spyOn(built.orchestrator, "startTask").mockImplementationOnce(async () => { throw new Error("worktree boom"); });
    const id = task("do the work");
    const res = await start(id, { assistantId: A });
    expect(res.statusCode).toBe(500);
    await until(() => live().length === 0, "the claim to be released");
    expect(built.tasks.get(id)?.state).toBe("FAILED");
    expect(attemptsOf(id)).toEqual([expect.objectContaining({ state: "dropped", exit_proof: "never_entered" })]);
  });

  it("a cancel between R and the session makes no provider call and releases the claim", async () => {
    await boot({ harness: true });
    const orig = built.orchestrator.startTask.bind(built.orchestrator);
    let open!: () => void; const gate = new Promise<void>((r) => { open = r; });
    vi.spyOn(built.orchestrator, "startTask").mockImplementationOnce(async (...args: Parameters<typeof orig>) => { await gate; return orig(...args); });
    const spy = vi.spyOn(built.registry.adapter(A), "start");
    const id = task("do the work");
    const pending = start(id, { assistantId: A });
    await until(() => live().length === 1, "the held claim");
    await built.app.inject({ method: "POST", url: `/api/tasks/${id}/cancel`, headers: auth() });
    open(); await pending;
    await until(() => live().length === 0, "the claim to be released");
    expect(spy).not.toHaveBeenCalled();
    expect(built.tasks.get(id)?.state).toBe("CANCELLED");
  });

  it("a start queues behind an older ready waiter on the same account even when a unit is free", async () => {
    await boot({ harness: true });
    const first = await holdFirst();
    const older = task("do the work");
    expect((await start(older, { assistantId: B })).statusCode).toBe(202);
    // The unit frees while the grant pass cannot run, so the older waiter is ready but not yet granted.
    built.scheduler.holdBoot();
    await releaseFirst(first);
    await until(() => built.tasks.get(first)?.state === "COMPLETED" && live().length === 0, "the unit to free");
    const newer = task("do the work");
    const res = await start(newer, { assistantId: A });
    expect(res.statusCode, res.body).toBe(202);
    expect(res.json()).toMatchObject({ queued: true, detail: expect.stringContaining(`task ${older} is ahead`) });
    // The pass resumes: the older waiter is granted first.
    await built.scheduler.reconcileOnBoot();
    await until(() => built.tasks.get(older)?.state !== "WAITING_RESOURCE", "the older waiter to be granted");
    expect(built.tasks.get(newer)?.state).toBe("WAITING_RESOURCE");
    await until(() => built.tasks.get(older)?.state === "COMPLETED" && built.tasks.get(newer)?.state === "COMPLETED", "both to run in order");
  });
});

describe("a full account with the scheduler disabled (PR #300 review)", () => {
  it("refuses the start 409 scheduler_disabled and writes nothing; a free account still starts", async () => {
    await boot({ harness: true, sched: false });
    const first = await holdFirst();
    const second = task("do the work");
    const res = await start(second, { assistantId: B });
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toMatchObject({ reason: "scheduler_disabled", account: "account:acct", currentState: "CREATED" });
    expect(built.tasks.get(second)?.state).toBe("CREATED");
    expect(attemptsOf(second)).toEqual([]);
    expect(claims(second)).toEqual([]);
    expect(built.scheduler.condition(second)).toBeUndefined();
    // Once the account frees, the same task starts.
    await releaseFirst(first);
    await until(() => built.tasks.get(first)?.state === "COMPLETED" && live().length === 0, "the first to finish");
    expect((await start(second, { assistantId: B })).statusCode).toBe(200);
  });
});

describe("the provider-entry commit's checks on a direct attempt (PR #300 review)", () => {
  it("refuses entry when the member was removed from its group after R (the key is gone, enforcement still on)", async () => {
    await boot({ harness: true });
    const orig = built.orchestrator.startTask.bind(built.orchestrator);
    let open!: () => void; const gate = new Promise<void>((r) => { open = r; });
    vi.spyOn(built.orchestrator, "startTask").mockImplementationOnce(async (...args: Parameters<typeof orig>) => { await gate; return orig(...args); });
    const spy = vi.spyOn(built.registry.adapter(A), "start");
    const id = task("do the work");
    const pending = start(id, { assistantId: A });
    await until(() => live().length === 1, "R to hold the account");
    config.accounts!.groups.acct!.members = [{ assistant: B, runAs: "plane" }];
    open(); await pending;
    await until(() => attemptsOf(id)[0]?.state === "dropped", "the commit to refuse");
    expect(attemptsOf(id)[0]!.reason).toMatch(/account_changed/);
    expect(spy).not.toHaveBeenCalled();
    expect(live()).toEqual([]);
  });

  it("refuses entry of a direct attempt bound to a dispatch that is no longer started", async () => {
    await boot({ harness: false, enforce: false });
    const id = task("do the work");
    // A wait that never fires gives the dispatch a real generation to hang from.
    built.scheduler.attach(id, { kind: "time", notBefore: new Date(Date.now() + 3_600_000).toISOString(), reason: "later" });
    const generation = built.scheduler.condition(id)!.generation;
    const dispatchId = "dispatch_FAKE-reparked-not-real";
    db.prepare(`INSERT INTO dispatches(dispatch_id,task_id,condition_generation,origin,execution_path,phase,routing_decision_id,created_at,updated_at)
      VALUES(?,?,?,?,?,'reparked',NULL,?,?)`).run(dispatchId, id, generation, "wake", "legacy", new Date().toISOString(), new Date().toISOString());
    const store = new AttemptStore(db);
    const held = store.createHeld({ taskId: id, kind: "direct", path: "legacy", slot: 0, dispatchId, runAs: "plane", queueKey: new Date().toISOString(), reason: "test" });
    const entry = db.transaction(() => store.enterInTransaction({ attemptId: held.attempt_id, path: "legacy" }))();
    expect(entry).toMatchObject({ ok: false, kind: "refused", reason: "dispatch_reparked" });
  });
});

describe("a held direct start is bounded by its launch deadline (PR #300 review finding 6, part 2c)", () => {
  /** A direct start whose `startTask` hangs before it creates a session, holding the granted claim. */
  async function hungStart() {
    await boot({ harness: true });
    const orig = built.orchestrator.startTask.bind(built.orchestrator);
    let open!: () => void; const gate = new Promise<void>((r) => { open = r; });
    vi.spyOn(built.orchestrator, "startTask").mockImplementationOnce(async (...args: Parameters<typeof orig>) => { await gate; return orig(...args); });
    const spy = vi.spyOn(built.registry.adapter(A), "start");
    const id = task("do the work");
    const pending = start(id, { assistantId: A });
    await until(() => live().length === 1, "R to hold the account");
    return { id, open, pending, spy };
  }

  it("R stamps the deadline, and a sweep past it drops the attempt, frees the account and holds the task", async () => {
    const { id, open, pending, spy } = await hungStart();
    const [held] = attemptsOf(id);
    const deadline = (db.prepare("SELECT deadline_at FROM execution_attempts WHERE attempt_id = ?").get(held!.attempt_id) as { deadline_at: string }).deadline_at;
    expect(Date.parse(deadline) - Date.now()).toBeGreaterThan(HELD_LAUNCH_MS - 5_000);
    // Before the deadline the sweep leaves it alone: the start in this process owns it.
    built.scheduler.releaseIfIdle(id, "sweep: test");
    expect(attemptsOf(id)[0]!.state).toBe("held");
    db.prepare("UPDATE execution_attempts SET deadline_at = ? WHERE attempt_id = ?").run(new Date(Date.now() - 1000).toISOString(), held!.attempt_id);
    built.scheduler.releaseIfIdle(id, "sweep: test");
    expect(attemptsOf(id)[0]).toMatchObject({ state: "dropped", exit_proof: "never_entered" });
    expect(live()).toEqual([]);
    expect(built.tasks.get(id)).toMatchObject({ state: "WAITING_INPUT", pause_kind: "harness_error" });
    // The hung start finally wakes: it is no longer the owner. It must not undo the hold, mint a
    // compat attempt, or call a provider (PR #307 review B1).
    open(); const res = await pending;
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toMatchObject({ reason: "launch_expired", state: "WAITING_INPUT" });
    await new Promise((r) => setTimeout(r, 200));
    expect(spy).not.toHaveBeenCalled();
    expect(built.tasks.get(id)).toMatchObject({ state: "WAITING_INPUT", pause_kind: "harness_error" });
    expect(attemptsOf(id)).toHaveLength(1);
    expect(built.scheduler.condition(id)).toBeUndefined();
    expect(live()).toEqual([]);
  });

  it("a late start stays refused when enforcement was turned off meanwhile: the provider is never called", async () => {
    const { id, open, pending, spy } = await hungStart();
    const [held] = attemptsOf(id);
    db.prepare("UPDATE execution_attempts SET deadline_at = ? WHERE attempt_id = ?").run(new Date(Date.now() - 1000).toISOString(), held!.attempt_id);
    built.scheduler.releaseIfIdle(id, "sweep: test");
    config.accounts!.enforce = false;
    open(); const res = await pending;
    expect(res.statusCode, res.body).toBe(409);
    await new Promise((r) => setTimeout(r, 200));
    expect(spy).not.toHaveBeenCalled();
    expect(built.tasks.get(id)).toMatchObject({ state: "WAITING_INPUT", pause_kind: "harness_error" });
    expect(attemptsOf(id)).toHaveLength(1);
  });

  it("does not bound a start whose session is bound: the run owns it, however long it waits", async () => {
    await boot({ harness: true });
    const first = await holdFirst();
    const [a] = attemptsOf(first);
    db.prepare("UPDATE execution_attempts SET deadline_at = ? WHERE attempt_id = ?").run(new Date(Date.now() - 1000).toISOString(), a!.attempt_id);
    expect(new AttemptStore(db).expiredLaunches(first)).toEqual([]);
    built.scheduler.releaseIfIdle(first, "sweep: test");
    expect(attemptsOf(first)[0]!.state).not.toBe("dropped");
    expect(live().map((c) => c.task_id)).toEqual([first]);
  });

  it("the commit refuses an unbound held attempt past its deadline (deadline_expired) and releases its claims", async () => {
    await boot({ harness: false, enforce: false });
    const id = task("do the work");
    const store = new AttemptStore(db);
    const held = store.createHeld({ taskId: id, kind: "direct", path: "legacy", slot: 0, runAs: "plane", queueKey: new Date().toISOString(), reason: "test" });
    db.prepare("UPDATE execution_attempts SET deadline_at = ? WHERE attempt_id = ?").run(new Date(Date.now() - 1000).toISOString(), held.attempt_id);
    const entry = db.transaction(() => store.enterInTransaction({ attemptId: held.attempt_id, path: "legacy" }))();
    expect(entry).toMatchObject({ ok: false, kind: "refused", reason: "deadline_expired" });
    expect(store.get(held.attempt_id)).toMatchObject({ state: "dropped", exit_proof: "never_entered" });
  });
});

describe("a confirmed composition digest is checked at the grant (packet 8.4 note 4, part 2c)", () => {
  /** A queued, confirmed start that the grant recomposes: `recomposed` stands in for the composer. */
  async function queuedConfirmed(recomposed: unknown) {
    await boot({ harness: true });
    const first = await holdFirst();
    const second = task("do the work");
    const res = await start(second, { assistantId: B, confirm: { assistantId: B, compositionDigest: null } });
    expect(res.statusCode, res.body).toBe(202);
    vi.spyOn(built.orchestrator, "recompose").mockResolvedValue(recomposed as never);
    const spy = vi.spyOn(built.registry.adapter(B), "start");
    await releaseFirst(first);
    return { second, spy };
  }

  it("refuses a grant whose recomposition is not the confirmed one: the task holds, no provider is called", async () => {
    const digest = `sha256:${"b".repeat(64)}`;
    const { second, spy } = await queuedConfirmed({ kind: "compose", composition: { required: false, compositionDigest: digest, bind: () => ({ ok: false, reason: "never bound" }), attachRun: () => undefined } });
    await until(() => built.tasks.get(second)?.state === "WAITING_INPUT", "the task to hold");
    expect(built.tasks.get(second)).toMatchObject({ pause_kind: "intervention_required" });
    expect(spy).not.toHaveBeenCalled();
    await until(() => attemptsOf(second)[0]?.state === "dropped" && live().length === 0, "the attempt to drop and the account to free");
    expect(built.scheduler.dispatches(second)).toEqual([expect.objectContaining({ phase: "aborted" })]);
  });

  it("runs a grant whose recomposition matches the confirmed digest", async () => {
    const { second } = await queuedConfirmed({ kind: "route_only" });
    await until(() => built.tasks.get(second)?.state === "COMPLETED", "the confirmed start to run");
  });
});
