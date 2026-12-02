/**
 * qcq-04b part 2c-3 (review packet 2.4.1 steps 3 and 5): the autopilot's check and the launch
 * deadline `D` inside the provider-entry commit. The commit is driven directly on a Harness
 * attempt with a stub autopilot, so the order of the refusals and what each leaves behind is
 * observable: a refused pass never admits (the window charge), whatever refused it.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig, type ResolvedConfig } from "../src/config.js";
import { openDb, type Db } from "../src/db/index.js";
import { AttemptStore, MIN_LAUNCH_MS, configureAccounts, enterProvider, type EntryContext } from "../src/modules/attempts.js";

let home: string; let db: Db; let config: ResolvedConfig;
const instant = Date.parse("2030-01-01T00:00:00Z");
const now = () => new Date(instant);
let n = 0;

function boot() {
  home = mkdtempSync(join(tmpdir(), "qcq-04b-gate-"));
  config = loadConfig({ AGENT_PLANE_HOME: home });
  db = openDb(config.dbPath);
  db.prepare("INSERT INTO assistants (id, provider) VALUES ('fake-a', 'fake')").run();
}
afterEach(() => { if (db?.open) db.close(); if (home) rmSync(home, { recursive: true, force: true }); });

/** A held Harness attempt with a current lease, ready for the commit. */
function held() {
  const at = new Date(instant).toISOString();
  const taskId = `AG-gate-${++n}`; const sessionId = `es_gate_${n}`;
  db.prepare("INSERT INTO tasks (id, goal, state, envelope, created_at, updated_at) VALUES (?, 'g', 'RUNNING', '{}', ?, ?)").run(taskId, at, at);
  db.prepare(`INSERT INTO runs (id, task_id, assistant_id, state, session_state, started_at, lease_token, lease_expires_at)
    VALUES (?, ?, 'fake-a', 'STARTING', 'STARTING', ?, 'FAKE-lease-not-real', '2999-01-01T00:00:00.000Z')`).run(sessionId, taskId, at);
  const store = new AttemptStore(db, now);
  const attempt = store.createHeld({ taskId, kind: "direct", path: "harness", slot: 0, runAs: "plane", sessionId, assistantId: "fake-a" });
  return { store, attempt, ctx: { sessionId, path: "harness", leaseToken: "FAKE-lease-not-real" } as EntryContext };
}
type Verdict = { refuse: string; detail: string } | { remainingMs: number } | undefined;
function stub(verdict: Verdict, admitVerdict?: { refuse: string; detail: string }) {
  const calls = { check: 0, admit: 0 };
  return { calls, autopilot: { check: () => { calls.check++; return verdict; }, admit: (_remainingMs: number | undefined) => { calls.admit++; return admitVerdict; } } };
}

describe("the autopilot's check inside the commit (packet 2.4.1 step 3)", () => {
  it("a refusal is typed, drops the attempt never_entered and admits nothing", () => {
    boot();
    const { store, attempt, ctx } = held(); const s = stub({ refuse: "window_closed", detail: "the window closed" });
    expect(enterProvider(db, { ...ctx, autopilot: s.autopilot }, now)).toMatchObject({ ok: false, kind: "refused", reason: "autopilot:window_closed" });
    expect(store.get(attempt.attempt_id)).toMatchObject({ state: "dropped", exit_proof: "never_entered", reason: "provider entry refused: autopilot:window_closed" });
    expect(s.calls).toEqual({ check: 1, admit: 0 });
  });

  it("admits exactly once, after every refusal has passed, and the attempt enters", () => {
    boot();
    const { store, attempt, ctx } = held(); const s = stub({ remainingMs: 120_000 });
    expect(enterProvider(db, { ...ctx, autopilot: s.autopilot }, now)).toMatchObject({ ok: true, remainingMs: 120_000 });
    expect(s.calls).toEqual({ check: 1, admit: 1 });
    expect(store.get(attempt.attempt_id)).toMatchObject({ state: "starting", deadline_at: new Date(instant + 120_000).toISOString() });
  });

  it("admit's own refusal refuses the entry: the attempt is dropped never_entered, not moved to starting (#312 review B1)", () => {
    boot();
    const { store, attempt, ctx } = held(); const s = stub({ remainingMs: 120_000 }, { refuse: "host_busy", detail: "busy at admit" });
    expect(enterProvider(db, { ...ctx, autopilot: s.autopilot }, now)).toMatchObject({ ok: false, kind: "refused", reason: "autopilot:host_busy" });
    expect(store.get(attempt.attempt_id)).toMatchObject({ state: "dropped", exit_proof: "never_entered", entered_at: null, reason: "provider entry refused: autopilot:host_busy" });
    expect(s.calls).toEqual({ check: 1, admit: 1 });
  });

  it("a refusal that comes first (ownership, a cancel, a missing claim, a changed account) never reaches it", () => {
    boot();
    // A cancelled task.
    let g = held(); db.prepare("UPDATE tasks SET state = 'CANCELLED' WHERE id = ?").run(g.attempt.task_id);
    let s = stub({ remainingMs: 120_000 });
    expect(enterProvider(db, { ...g.ctx, autopilot: s.autopilot }, now)).toMatchObject({ ok: false, reason: "task_cancelled" });
    expect(s.calls).toEqual({ check: 0, admit: 0 });
    // A claim the attempt needs and does not hold.
    g = held(); db.prepare("INSERT INTO attempt_requirements (attempt_id, resource, units, queued_at) VALUES (?, 'gpu', 1, 't')").run(g.attempt.attempt_id);
    s = stub({ remainingMs: 120_000 });
    expect(enterProvider(db, { ...g.ctx, autopilot: s.autopilot }, now)).toMatchObject({ ok: false, reason: "claim_missing:gpu" });
    expect(s.calls).toEqual({ check: 0, admit: 0 });
    // An account declared since the attempt was granted under none.
    g = held();
    configureAccounts(db, () => ({ enforce: true, defaultLimit: null, maxInheritedKeys: 3, groups: { acct: { provider: "fake", limit: 1, members: [{ assistant: "fake-a", runAs: "plane" }] } } }));
    s = stub({ remainingMs: 120_000 });
    expect(enterProvider(db, { ...g.ctx, autopilot: s.autopilot }, now)).toMatchObject({ ok: false, reason: "account_changed" });
    expect(s.calls).toEqual({ check: 0, admit: 0 });
  });
});

describe("the launch deadline D (packet 2.4.1 step 5)", () => {
  it("refuses deadline_expired when the autopilot's term leaves less than the minimum, and admits nothing", () => {
    boot();
    const { store, attempt, ctx } = held(); const s = stub({ remainingMs: MIN_LAUNCH_MS - 1 });
    expect(enterProvider(db, { ...ctx, autopilot: s.autopilot }, now)).toMatchObject({ ok: false, kind: "refused", reason: "deadline_expired" });
    expect(store.get(attempt.attempt_id)).toMatchObject({ state: "dropped", exit_proof: "never_entered" });
    expect(s.calls).toEqual({ check: 1, admit: 0 });
  });

  it("D is the earlier of the request's runtime bound and the autopilot's term, stored as deadline_at", () => {
    boot();
    let g = held(); let s = stub({ remainingMs: 90_000 });
    expect(enterProvider(db, { ...g.ctx, runtimeBoundMs: 60_000, autopilot: s.autopilot }, now)).toMatchObject({ ok: true, remainingMs: 60_000 });
    expect(g.store.get(g.attempt.attempt_id)!.deadline_at).toBe(new Date(instant + 60_000).toISOString());
    g = held(); s = stub({ remainingMs: 30_000 });
    expect(enterProvider(db, { ...g.ctx, runtimeBoundMs: 60_000, autopilot: s.autopilot }, now)).toMatchObject({ ok: true, remainingMs: 30_000 });
  });

  it("a short request bound alone is the runner's timer to enforce, not a refusal", () => {
    boot();
    const { store, attempt, ctx } = held();
    expect(enterProvider(db, { ...ctx, runtimeBoundMs: 200 }, now)).toMatchObject({ ok: true, remainingMs: 200 });
    expect(store.get(attempt.attempt_id)).toMatchObject({ state: "starting" });
  });
});
