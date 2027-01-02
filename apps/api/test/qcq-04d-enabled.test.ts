/**
 * qcq-04d part 3: account enforcement enabled through CONFIG (no test seam), end to end, and no compat write left
 * (review packet section 5 test 7, 2.12). `scheduling.accounts.enforce: true` is written to the workspace's
 * config.yaml and loaded by `loadConfig`; a limit of 1 makes every account contention observable.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AssistantId } from "@agent-plane/core";
import { credentialPath, readCredential } from "../src/auth/credential-file.js";
import { loadConfig, type ResolvedConfig } from "../src/config.js";
import { openDb, type Db } from "../src/db/index.js";
import { AttemptStore, configureExitProofs, stopExitWatches } from "../src/modules/attempts.js";
import { FakeExitEvidence, setExitEvidence } from "../src/modules/exit-evidence.js";
import { buildServer, type BuiltServer } from "../src/server.js";
import { until } from "./helpers/wait.js";

let home: string; let db: Db; let config: ResolvedConfig; let built: BuiltServer;
const A = "fake-a" as AssistantId; const B = "fake-b" as AssistantId;

const YAML = `assistants:
  fake-a: { provider: fake }
  fake-b: { provider: fake }
scheduling:
  accounts:
    enforce: true
    groups:
      acct:
        provider: fake
        limit: 1
        members:
          - { assistant: fake-a, runAs: plane }
          - { assistant: fake-b, runAs: plane }
`;

async function boot(yaml = YAML) {
  home = mkdtempSync(join(tmpdir(), "qcq-04d-enabled-"));
  mkdirSync(join(home, "personal"), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, "personal", "config.yaml"), yaml);
  await build();
}
/** Stop the plane and start it again on the same home and database, in the entry's boot order. */
async function restart() {
  await built.orchestrator.shutdown(); await built.app.close(); stopExitWatches(db); db.close();
  await build();
  built.holdBoot();
  await built.orchestrator.reconcileOnBoot();
  await built.scheduler.reconcileOnBoot();
  built.releaseBoot();
}
async function build() {
  config = loadConfig({ AGENT_PLANE_HOME: home });
  expect(config.accounts?.enforce).toBe(true); // from the file, through the build gate
  config.execution.harnessModes.single = true;
  config.policy.approvalMode = "prompt-on-escalation"; // `[FAKE:APPROVAL]` holds a live provider until answered
  db = openDb(config.dbPath); built = buildServer({ config, db });
  built.registry.init(); await built.registry.syncAll();
  for (const id of Object.keys(config.assistants) as AssistantId[]) Object.defineProperty(built.registry.adapter(id), "scopedSpawn", { value: true });
  setExitEvidence(db, new FakeExitEvidence());
  configureExitProofs(db, { watchMs: 5 });
}
afterEach(async () => {
  if (built) { await built.orchestrator.shutdown(); await built.app.close(); }
  if (db?.open) { stopExitWatches(db); db.close(); }
  if (home) rmSync(home, { recursive: true, force: true });
  built = undefined as never; db = undefined as never; home = "";
  vi.restoreAllMocks();
});

const auth = () => ({ authorization: `Bearer ${readCredential(credentialPath(config.dir)).secrets[0]!.secret}` });
const start = (taskId: string, payload: Record<string, unknown> = {}) => built.app.inject({ method: "POST", url: `/api/tasks/${taskId}/start`, headers: auth(), payload });
const task = (goal: string) => built.tasks.create({ goal }).taskId;
type Attempt = { attempt_id: string; kind: string; state: string; account_key: string | null; exit_proof: string | null; reason: string | null; assistant_id: string | null };
const attemptsOf = (taskId: string) => db.prepare("SELECT * FROM execution_attempts WHERE task_id = ? ORDER BY created_at, rowid").all(taskId) as Attempt[];
const allAttempts = () => db.prepare("SELECT * FROM execution_attempts").all() as Attempt[];
const live = () => db.prepare("SELECT task_id FROM resource_claims WHERE resource = 'account:acct' AND released_at IS NULL").all() as { task_id: string }[];
const pendingApproval = (taskId: string) => db.prepare("SELECT a.provider_request_id AS id FROM approvals a JOIN runs r ON r.id = a.session_id WHERE r.task_id = ? AND a.state = 'pending'").get(taskId) as { id: string } | undefined;

describe("account enforcement enabled by config, limit 1", () => {
  it("a second start queues behind the first and runs when the account frees; every attempt was written by R", async () => {
    await boot();
    const first = task("hold the account [FAKE:APPROVAL]");
    expect((await start(first, { assistantId: A })).statusCode).toBe(200);
    await until(() => pendingApproval(first) !== undefined, "the first to hold the account");
    const second = task("do the work");
    expect((await start(second, { assistantId: B })).statusCode).toBe(202);
    expect(live().map((c) => c.task_id)).toEqual([first]);
    await built.orchestrator.respondApproval(first, pendingApproval(first)!.id, true);
    await until(() => built.tasks.get(second)?.state === "COMPLETED" && live().length === 0, "the queued start to run and release");
    expect(allAttempts().every((a) => a.state === "settled" && a.account_key === "account:acct" && a.exit_proof === "unscoped_exit")).toBe(true);
    expect(allAttempts().filter((a) => /^compat/.test(a.reason ?? ""))).toEqual([]);
  });

  const C = "fake-c" as AssistantId;
  const separate = `assistants:
  fake-a: { provider: fake }
  fake-b: { provider: fake }
  fake-c: { provider: fake }
scheduling:
  accounts:
    enforce: true
    groups:
      acct: { provider: fake, limit: 1, members: [{ assistant: fake-a, runAs: plane }] }
      second: { provider: fake, limit: 1, members: [{ assistant: fake-b, runAs: plane }] }
      third: { provider: fake, limit: 1, members: [{ assistant: fake-c, runAs: plane }] }
`;
  async function occupy(assistantId: AssistantId) {
    const id = task("Hold this account [FAKE:APPROVAL]");
    expect((await start(id, { assistantId })).statusCode).toBe(200);
    await until(() => !!pendingApproval(id), "account held");
    return id;
  }
  it("reports the new busy account once and preserves the queue position", async () => {
    await boot(separate);
    await occupy(A);
    await occupy(B);
    const id = task("Explain this file");
    expect((await start(id)).statusCode).toBe(202);
    const before = built.scheduler.condition(id)!;
    expect(before.resource).toBe("account:acct");
    built.cooldowns.penalize(A, "failure", "cooldown");
    await built.scheduler.grantPass();
    await built.scheduler.grantPass();
    const after = built.scheduler.condition(id)!;
    expect(after).toMatchObject({ resource: "account:second", resourceQueuedAt: before.resourceQueuedAt, state: "active" });
    expect(after.reason).toContain("account:second");
    expect(after.history.at(-1)?.reason).toBe(after.reason);
    expect(built.scheduler.events(id).filter(e => e.type === "wait.replaced")).toHaveLength(1);
    expect(live().some(c => c.task_id === id)).toBe(false);
  });

  it.each(["automatic", "manual"])("respects a queued %s continuation when the target cools down", async kind => {
    await boot(separate);
    await occupy(B);
    const manual = kind === "manual";
    const id = manual ? await occupy(A) : task("Ship the feature [FAKE:LIMIT]");
    if (manual) await built.orchestrator.handoff(id, B);
    else expect((await start(id, { assistantId: A })).statusCode).toBe(200);
    await until(() => attemptsOf(id).some(a => a.state === "queued" && a.assistant_id === B), "B queued");
    built.cooldowns.clear(A);
    db.prepare("DELETE FROM quota_snapshots WHERE assistant_id = ?").run(A);
    built.cooldowns.penalize(B, "failure", "cooldown");
    await built.scheduler.grantPass();
    expect(attemptsOf(id).at(-1)?.assistant_id).toBe(manual ? B : C);
    if (manual) expect(built.tasks.get(id)?.state).toBe("WAITING_RESOURCE");
    else {
      await until(() => built.tasks.get(id)?.state === "COMPLETED", "automatic failover to C");
      expect(attemptsOf(id).map(a => a.assistant_id)).toEqual([A, C]);
    }
  });

  it("a failover goes through the wait and holds the account for its successor, with no compat attempt", async () => {
    await boot();
    const id = task("Ship the feature [FAKE:LIMIT]");
    expect((await start(id, { assistantId: A })).statusCode).toBe(200);
    await until(() => built.tasks.get(id)?.state === "COMPLETED" && live().length === 0, "the failover to finish");
    expect(db.prepare("SELECT assistant_id FROM runs WHERE task_id = ? ORDER BY started_at").all(id)).toEqual([{ assistant_id: A }, { assistant_id: B }]);
    const attempts = attemptsOf(id);
    expect(attempts).toHaveLength(2);
    expect(attempts.every((a) => a.account_key === "account:acct" && !/^compat/.test(a.reason ?? ""))).toBe(true);
  });

  it("a start that nobody reserved claims the account now, or is refused when it is full (it never runs unclaimed)", async () => {
    await boot();
    const holder = task("hold the account [FAKE:APPROVAL]");
    expect((await start(holder, { assistantId: A })).statusCode).toBe(200);
    await until(() => pendingApproval(holder) !== undefined, "the holder");
    const other = task("do the work");
    built.tasks.transition(other, "ROUTING");
    await expect(built.orchestrator.startTask(other, B)).rejects.toThrow(/account_busy: account:acct/);
    expect(live().map((c) => c.task_id)).toEqual([holder]);
    expect(attemptsOf(other).map((a) => a.state)).toEqual(["dropped"]);
    await built.orchestrator.respondApproval(holder, pendingApproval(holder)!.id, true);
    await until(() => built.tasks.get(holder)?.state === "COMPLETED" && live().length === 0, "the holder to finish");
    const free = task("do the work");
    built.tasks.transition(free, "ROUTING");
    await built.orchestrator.startTask(free, B);
    await until(() => built.tasks.get(free)?.state === "COMPLETED" && live().length === 0, "the unreserved start to finish");
    expect(attemptsOf(free)).toEqual([expect.objectContaining({ kind: "direct", state: "settled", account_key: "account:acct" })]);
  });
});

describe("a dispatch reserved before attempts existed (packet 2.3.1)", () => {
  it("gets its attempt once, at boot, and a session never creates one lazily", async () => {
    await boot();
    const id = task("do the work");
    built.scheduler.attach(id, { kind: "time", notBefore: new Date(Date.now() + 3_600_000).toISOString(), reason: "later" });
    const generation = built.scheduler.condition(id)!.generation;
    db.prepare(`INSERT INTO dispatches(dispatch_id,task_id,condition_generation,origin,execution_path,phase,created_at,updated_at)
      VALUES('dispatch_old',?,?,'wake','harness','reserved',?,?)`).run(id, generation, new Date().toISOString(), new Date().toISOString());
    expect(attemptsOf(id)).toEqual([]);
    const store = new AttemptStore(db);
    db.transaction(() => store.backfillReservedDispatches())();
    expect(attemptsOf(id)).toEqual([expect.objectContaining({ kind: "dispatch", state: "queued", reason: "migrated: reserved dispatch", account_key: null })]);
    db.transaction(() => store.backfillReservedDispatches())();
    expect(attemptsOf(id)).toHaveLength(1); // once
  });

  it("the boot runs the backfill before the owner reconcile and the sweep", async () => {
    await boot();
    const calls: string[] = [];
    vi.spyOn(AttemptStore.prototype, "backfillReservedDispatches").mockImplementation(() => { calls.push("backfill"); return []; });
    vi.spyOn(AttemptStore.prototype, "reconcileOwners").mockImplementation(() => { calls.push("owners"); return { released: [], changed: [] }; });
    await built.scheduler.reconcileOnBoot();
    expect(calls.slice(0, 2)).toEqual(["backfill", "owners"]);
  });

  /** A dispatch a pre-attempts plane reserved and never routed: `reserved`, a consumed wait, no attempt, no claim. */
  const oldDispatch = (id: string, phase: "reserved" | "start_attempted" = "reserved") => {
    built.scheduler.attach(id, { kind: "time", notBefore: new Date(Date.now() + 3_600_000).toISOString(), reason: "later" });
    const generation = built.scheduler.condition(id)!.generation;
    db.prepare("UPDATE wait_conditions SET state = 'consumed', consumed_at = ?, consumed_by = 'wake' WHERE task_id = ? AND generation = ?").run(new Date().toISOString(), id, generation);
    db.prepare(`INSERT INTO dispatches(dispatch_id,task_id,condition_generation,origin,execution_path,phase,created_at,updated_at)
      VALUES(?,?,?,'wake','harness',?,?,?)`).run(`dispatch_old_${id}`, id, generation, phase, new Date().toISOString(), new Date().toISOString());
    db.prepare("UPDATE tasks SET state = 'ROUTING' WHERE id = ?").run(id);
  };

  it("with enforcement on, a backfilled reserved dispatch is routed through R and runs on the account (#327 review B1)", async () => {
    await boot();
    const id = task("do the work");
    oldDispatch(id);
    await restart();
    await until(() => built.tasks.get(id)?.state === "COMPLETED" && live().length === 0, "the dispatch to finish");
    expect(attemptsOf(id)).toEqual([expect.objectContaining({ kind: "dispatch", state: "settled", account_key: "account:acct" })]);
  });

  it("two such dispatches at limit 1 never run at once", async () => {
    await boot();
    const x = task("hold [FAKE:APPROVAL]"); const y = task("hold [FAKE:APPROVAL]");
    oldDispatch(x); oldDispatch(y);
    await restart();
    await until(() => pendingApproval(x) !== undefined || pendingApproval(y) !== undefined, "one of them to hold the account");
    await new Promise((r) => setTimeout(r, 300));
    const holders = [x, y].filter((t) => pendingApproval(t) !== undefined);
    expect(holders).toHaveLength(1);
    expect(live().map((c) => c.task_id)).toEqual(holders);
    const other = holders[0] === x ? y : x;
    expect(built.tasks.get(other)?.state).toBe("WAITING_RESOURCE");
    expect(attemptsOf(other).filter((a) => a.state === "live")).toEqual([]);
    // The waiter gets its turn when the holder finishes.
    await built.orchestrator.respondApproval(holders[0]!, pendingApproval(holders[0]!)!.id, true);
    await until(() => pendingApproval(other) !== undefined, "the second dispatch to take the account");
    expect(live().map((c) => c.task_id)).toEqual([other]);
  });

  it("a start_attempted dispatch is re-parked as never entered, not run blind", async () => {
    await boot();
    const id = task("do the work");
    oldDispatch(id, "start_attempted");
    await restart();
    await until(() => built.tasks.get(id)?.state === "COMPLETED" && live().length === 0, "the dispatch to finish");
    expect(attemptsOf(id).some((a) => a.state === "settled" && a.account_key === "account:acct")).toBe(true);
  });
});

describe("no compat write remains (packet section 5 test 7)", () => {
  it("no source file names a compat attempt", () => {
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) { if (name !== "migrations") walk(path); continue; }
        if (!name.endsWith(".ts")) continue;
        const text = readFileSync(path, "utf8");
        if (/["'`]compat[:"'`]|ensureDispatchAttempt|openLegacyAttempt/.test(text)) hits.push(path);
      }
    };
    walk(join(__dirname, "..", "src"));
    expect(hits).toEqual([]);
  });
});
