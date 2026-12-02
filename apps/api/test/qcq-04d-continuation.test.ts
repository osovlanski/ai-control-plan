/**
 * qcq-04d part 2 (review packet 2.5.1, 2.9): with account enforcement on, a failover or a manual handoff is
 * recorded as intent and goes through W, R and G instead of starting inline, because the successor's account is
 * decided only once it is routed. Enforcement is switched on through the packet 2.12 seam.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AssistantId } from "@agent-plane/core";
import { loadConfig, type ResolvedConfig } from "../src/config.js";
import { credentialPath, readCredential } from "../src/auth/credential-file.js";
import { openDb, type Db } from "../src/db/index.js";
import { AttemptStore, configureExitProofs, stopExitWatches } from "../src/modules/attempts.js";
import { FakeExitEvidence, setExitEvidence } from "../src/modules/exit-evidence.js";
import { buildServer, type BuiltServer } from "../src/server.js";

let home: string; let db: Db; let config: ResolvedConfig; let built: BuiltServer;
const A = "fake-a" as AssistantId; const B = "fake-b" as AssistantId;

async function boot(opts: { enforce: boolean; limit?: number; maxInheritedKeys?: number; resources?: Record<string, number> }) {
  home = mkdtempSync(join(tmpdir(), "qcq-04d-cont-"));
  config = loadConfig({ AGENT_PLANE_HOME: home });
  config.assistants = { [A]: { provider: "fake" }, [B]: { provider: "fake" } };
  config.scheduler = { ...config.scheduler, enabled: true, resources: opts.resources ?? {} };
  config.execution.harnessModes.single = true;
  config.policy.approvalMode = "prompt-on-escalation"; // `[FAKE:APPROVAL]` holds a live provider until answered
  config.accounts = { enforce: opts.enforce, defaultLimit: null, maxInheritedKeys: opts.maxInheritedKeys ?? 3,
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

type Attempt = { attempt_id: string; state: string; account_key: string | null; queue_key: string; inherited_hops: number; reason: string | null; assistant_id: string | null; candidate_slot: number; dispatch_id: string | null };
const attemptsOf = (taskId: string) => db.prepare("SELECT * FROM execution_attempts WHERE task_id = ? ORDER BY created_at, rowid").all(taskId) as Attempt[];
const runsOf = (taskId: string) => db.prepare("SELECT id, assistant_id, state FROM runs WHERE task_id = ? ORDER BY started_at").all(taskId) as { id: string; assistant_id: string; state: string }[];
async function until(what: () => boolean, label: string) {
  for (let i = 0; i < 600; i++) { if (what()) return; await new Promise((r) => setTimeout(r, 10)); }
  throw new Error(`timed out waiting for ${label}`);
}
const pendingApproval = (taskId: string) => db.prepare("SELECT a.provider_request_id AS id FROM approvals a JOIN runs r ON r.id = a.session_id WHERE r.task_id = ? AND a.state = 'pending'").get(taskId) as { id: string } | undefined;
const auth = () => ({ authorization: `Bearer ${readCredential(credentialPath(config.dir)).secrets[0]!.secret}` });
/** A direct start through R, as the route runs it: with enforcement on an unreserved start is refused at provider entry (part 3). */
async function start(goal: string): Promise<string> {
  const taskId = built.tasks.create({ goal }).taskId;
  const res = await built.app.inject({ method: "POST", url: `/api/tasks/${taskId}/start`, headers: auth(), payload: {} });
  expect(res.statusCode).toBe(200);
  return taskId;
}
/** The account fills between the predecessor's end and the successor's wait (a different task takes the unit). */
function fillAccountAtDeferral() {
  const original = built.scheduler.deferForResource.bind(built.scheduler);
  vi.spyOn(built.scheduler, "deferForResource").mockImplementation(async (...args) => { occupant(); return original(...args); });
}
/** Another task occupying the account with a legacy owner: no claim, one unit (the first-enable kind). */
function occupant(): string {
  const taskId = built.tasks.create({ goal: "Other work" }).taskId;
  built.tasks.transition(taskId, "ROUTING"); built.tasks.transition(taskId, "RUNNING");
  const store = new AttemptStore(db);
  const a = db.transaction(() => store.createHeld({ taskId, kind: "direct", path: "legacy", slot: 0, runAs: "plane", assistantId: A, reason: "fixture: occupant" }))();
  db.prepare("UPDATE execution_attempts SET state = 'live', entered_at = ?, entered_boot_id = ?, occupies_account = 'account:acct' WHERE attempt_id = ?")
    .run(new Date().toISOString(), new FakeExitEvidence().bootId(), a.attempt_id);
  return a.attempt_id;
}

describe("failover as recorded intent (packet 2.9)", () => {
  it("with the account free, the successor is a queued wake that R holds on the account, and it inherits its predecessor's key", async () => {
    await boot({ enforce: true });
    const taskId = await start("Ship the feature [FAKE:LIMIT]");
    expect(await built.orchestrator.waitForSettled(taskId)).toBe("COMPLETED");
    expect(runsOf(taskId).map((r) => r.assistant_id)).toEqual([A, B]);
    const [first, second] = attemptsOf(taskId) as [Attempt, Attempt];
    expect(second).toMatchObject({ kind: "dispatch", account_key: "account:acct", assistant_id: B, inherited_hops: 1, state: "settled" });
    expect(second.queue_key).toBe(first.queue_key); // it keeps its predecessor's place, within maxInheritedKeys
    const wait = db.prepare("SELECT continuation FROM wait_conditions WHERE task_id = ? ORDER BY generation DESC LIMIT 1").get(taskId) as { continuation: string | null };
    expect(JSON.parse(wait.continuation ?? "{}")).toMatchObject({ trigger: "quota" });
  });

  it("with the account full, the continuation waits as intent and starts when the account frees", async () => {
    await boot({ enforce: true });
    fillAccountAtDeferral();
    const taskId = await start("Ship the feature [FAKE:LIMIT]");
    await until(() => built.tasks.get(taskId)?.state === "WAITING_RESOURCE", "the continuation waits");
    expect(runsOf(taskId).map((r) => r.assistant_id)).toEqual([A]); // nothing started on B
    const waiting = attemptsOf(taskId).find((a) => a.state === "queued");
    expect(waiting).toMatchObject({ account_key: "account:acct", assistant_id: B });
    await built.scheduler.reconcileOnBoot(); // the occupant settles with the weak proof its kind allows
    await built.scheduler.grantPass();
    expect(await built.orchestrator.waitForSettled(taskId)).toBe("COMPLETED");
    expect(runsOf(taskId).map((r) => r.assistant_id)).toEqual([A, B]);
  });

  it("a lineage stops inheriting after maxInheritedKeys and takes its own age", async () => {
    await boot({ enforce: true, maxInheritedKeys: 0 });
    const taskId = await start("Ship the feature [FAKE:LIMIT]");
    expect(await built.orchestrator.waitForSettled(taskId)).toBe("COMPLETED");
    const [first, second] = attemptsOf(taskId) as [Attempt, Attempt];
    expect(second.inherited_hops).toBe(0);
    expect(second.queue_key).not.toBe(first.queue_key);
  });

  it("with enforcement off the failover starts inline, exactly as before (no wait, no inherited key)", async () => {
    await boot({ enforce: false });
    const taskId = await start("Ship the feature [FAKE:LIMIT]");
    expect(await built.orchestrator.waitForSettled(taskId)).toBe("COMPLETED");
    expect(attemptsOf(taskId).every((a) => a.inherited_hops === 0 && a.reason !== "wake")).toBe(true);
    expect(db.prepare("SELECT COUNT(*) AS n FROM wait_conditions WHERE task_id = ?").get(taskId)).toEqual({ n: 0 });
  });
});

/** A task attached to the host pool `gpu`, run to completion through a failover (A then B). */
async function poolFailover(): Promise<[Attempt, Attempt]> {
  const taskId = built.tasks.create({ goal: "Ship the feature [FAKE:LIMIT]" }).taskId;
  built.scheduler.attach(taskId, { kind: "resource", resource: "gpu", reason: "needs a slot" });
  await new Promise((r) => setTimeout(r, 30));
  await built.scheduler.tick();
  expect(await built.orchestrator.waitForSettled(taskId)).toBe("COMPLETED");
  const rows = attemptsOf(taskId);
  expect(rows).toHaveLength(2);
  return rows as [Attempt, Attempt];
}

describe("the inheritance bound with a host pool (#321 review B1)", () => {
  it("after maxInheritedKeys the successor takes its own age, not the pool age the wait carried", async () => {
    await boot({ enforce: true, maxInheritedKeys: 0, resources: { gpu: 2 } });
    const [first, second] = await poolFailover();
    expect(second.inherited_hops).toBe(0);
    expect(second.queue_key).not.toBe(first.queue_key);
  });
  it("within the bound it still inherits, pool or not", async () => {
    await boot({ enforce: true, resources: { gpu: 2 } });
    const [first, second] = await poolFailover();
    expect(second.inherited_hops).toBe(1);
    expect(second.queue_key).toBe(first.queue_key);
  });
  it("with enforcement off the pool age is carried exactly as before: no hop is counted", async () => {
    await boot({ enforce: false, resources: { gpu: 2 } });
    const [first, second] = await poolFailover();
    expect(second.inherited_hops).toBe(0);
    expect(second.queue_key).toBe(first.queue_key); // K4b: the continuation keeps the pool's seniority
  });
});

describe("what continues through the wait (packet 2.9)", () => {
  it("only a single-path task: a compare or race task still continues inline", async () => {
    await boot({ enforce: true });
    const single = built.tasks.create({ goal: "one" }).taskId;
    expect(built.scheduler.continuesThroughWait(single)).toBe(true);
    for (const mode of ["compare", "race"] as const) {
      const other = built.tasks.create({ goal: mode }).taskId;
      built.tasks.setMode(other, mode);
      expect(built.scheduler.continuesThroughWait(other)).toBe(false);
    }
  });
  it("a plain wake of a task with a settled attempt is not a continuation: it takes its own key", async () => {
    await boot({ enforce: true });
    const taskId = await start("Ship the feature [FAKE:LIMIT]");
    expect(await built.orchestrator.waitForSettled(taskId)).toBe("COMPLETED");
    const before = attemptsOf(taskId);
    const other = built.tasks.create({ goal: "Plain wake" }).taskId;
    // The same task shape, minus the continuation intent: a time wait of a task whose slot 0 is settled.
    db.prepare("UPDATE execution_attempts SET task_id = ? WHERE attempt_id = ?").run(other, before[0]!.attempt_id);
    built.scheduler.attach(other, { kind: "time", notBefore: new Date().toISOString(), reason: "go" });
    const attachedBy = new Date().toISOString();
    await new Promise((r) => setTimeout(r, 30));
    await built.scheduler.tick();
    await until(() => attemptsOf(other).length === 2, "the wake's attempt");
    const woken = attemptsOf(other)[1]!;
    expect(woken.inherited_hops).toBe(0);
    expect(woken.queue_key).not.toBe(before[0]!.queue_key);
    // An ordinary wake keeps the age the wait began with, not the moment it woke.
    expect(woken.queue_key <= attachedBy).toBe(true);
  });
});

describe("manual handoff as recorded intent (packet 2.9)", () => {
  it("goes through W and R and runs on the account, recording the handoff row", async () => {
    await boot({ enforce: true });
    const taskId = await start("Long task [FAKE:APPROVAL]");
    await until(() => !!pendingApproval(taskId), "the approval");
    const result = await built.orchestrator.handoff(taskId, B);
    expect("runId" in result ? result.assistantId : result).toBe(B);
    const successor = attemptsOf(taskId).find((a) => a.assistant_id === B);
    expect(successor).toMatchObject({ account_key: "account:acct", });
    const row = db.prepare("SELECT trigger, to_run_id FROM handoffs WHERE task_id = ? AND trigger = 'manual'").get(taskId) as { to_run_id: string | null };
    expect(row.to_run_id).toBeTruthy();
  });

  it("with the account full, the handoff is deferred and nothing starts until the account frees", async () => {
    await boot({ enforce: true });
    fillAccountAtDeferral();
    const taskId = await start("Long task [FAKE:APPROVAL]");
    await until(() => !!pendingApproval(taskId), "the approval");
    const result = await built.orchestrator.handoff(taskId, B);
    expect(result).toMatchObject({ deferred: "resource", resource: "account:acct" });
    expect(runsOf(taskId).map((r) => r.assistant_id)).toEqual([A]);
  });
});
