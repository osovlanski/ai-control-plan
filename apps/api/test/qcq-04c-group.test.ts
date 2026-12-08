/**
 * qcq-04c part 1 (review packet 2.7 steps 1 to 3, 2.5.2 G for a candidate): a compare or race group
 * opens in one transaction, a candidate is granted or queued on its own slot, a queued candidate
 * launches from its bound plan when the grant pass grants it, and the group settles on drops.
 * Enforcement on through the 2.12 seam (`config.accounts` set directly). Members spawn into a unit
 * the fake exit evidence reads, so an account claim is released by a strong proof (2.6.1).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { AttemptStore, configureExitProofs, stopExitWatches } from "../src/modules/attempts.js";
import { SessionStore } from "../src/modules/harness/session-store.js";
import { FakeExitEvidence, setExitEvidence } from "../src/modules/exit-evidence.js";
import { bootRig, type Rig } from "./helpers/composer-cockpit.js";

let rig: Rig | undefined;
const pendingCandidateLaunches = new Set<Promise<void>>();
const pendingSessionSettlements = new Set<Promise<void>>();
afterEach(async () => {
  const running = rig;
  rig = undefined;
  if (running) {
    try {
      running.built.scheduler.stop();
      const bridge = (running.built.orchestrator as unknown as { harnessBridge: { markPlaneOwnsTerminal(sessionId: string): void } }).harnessBridge;
      const liveSessions = running.db.prepare("SELECT id FROM runs WHERE execution_request_id IS NOT NULL AND ended_at IS NULL").all() as { id: string }[];
      for (const { id } of liveSessions) bridge.markPlaneOwnsTerminal(id);
      const openTasks = running.db.prepare("SELECT id FROM tasks WHERE state IN ('RUNNING', 'WAITING_INPUT')").all() as { id: string }[];
      for (const task of openTasks) await running.built.orchestrator.cancelTask(task.id);
      await running.built.orchestrator.shutdown();
      while (pendingCandidateLaunches.size > 0 || pendingSessionSettlements.size > 0) {
        await Promise.all([...pendingCandidateLaunches, ...pendingSessionSettlements]);
      }
    } finally {
      stopExitWatches(running.db);
      await running.close();
    }
  }
  vi.restoreAllMocks();
});

const CLAUDES = { "fake-a": { provider: "fake" }, "fake-c": { provider: "fake" }, "fake-d": { provider: "fake" } } as const;
const GOAL = "Add a typed helper to the TypeScript parser module";

async function boot(opts: { enforce?: boolean; limit?: number; harnessCandidates?: boolean; third?: boolean } = {}) {
  rig = await bootRig({
    assistants: CLAUDES,
    configure: (c) => {
      c.policy.approvalMode = "prompt-on-escalation"; // `[FAKE:APPROVAL]` holds a live provider until answered
      c.accounts = { enforce: opts.enforce ?? true, defaultLimit: null, maxInheritedKeys: 3,
        groups: { acct: { provider: "fake", limit: opts.limit ?? 1, members: [{ assistant: "fake-a", runAs: "plane" }, { assistant: "fake-c", runAs: "plane" }, ...(opts.third ? [{ assistant: "fake-d", runAs: "plane" as const }] : [])] } } };
    },
  });
  for (const id of ["fake-a", "fake-c", "fake-d"]) Object.defineProperty(rig.built.registry.adapter(id as never), "scopedSpawn", { value: true });
  setExitEvidence(rig.db, new FakeExitEvidence());
  configureExitProofs(rig.db, { watchMs: 5 });
  const lifecycle = rig.built.orchestrator as unknown as {
    harnessBridge: { start: (input: unknown, onSettled: (result: unknown, sessionId: string) => void | Promise<void>) => unknown };
    launchGrantedCandidate: (attemptId: string) => Promise<void>;
  };
  const bridge = lifecycle.harnessBridge;
  const start = bridge.start.bind(bridge);
  vi.spyOn(bridge, "start").mockImplementation((input, onSettled) => {
    let finish!: () => void;
    const settled = new Promise<void>((resolve) => { finish = resolve; });
    pendingSessionSettlements.add(settled);
    try {
      return start(input, async (result, sessionId) => {
        try { await onSettled(result, sessionId); }
        finally { finish(); pendingSessionSettlements.delete(settled); }
      });
    } catch (error) {
      finish();
      pendingSessionSettlements.delete(settled);
      throw error;
    }
  });
  const launchCandidate = lifecycle.launchGrantedCandidate.bind(lifecycle);
  vi.spyOn(lifecycle, "launchGrantedCandidate").mockImplementation((attemptId) => {
    const launch = launchCandidate(attemptId);
    pendingCandidateLaunches.add(launch);
    void launch.then(() => pendingCandidateLaunches.delete(launch), () => pendingCandidateLaunches.delete(launch));
    return launch;
  });
  return rig;
}

type Attempt = { attempt_id: string; kind: string; state: string; candidate_slot: number; assistant_id: string | null; account_key: string | null; exit_proof: string | null; reason: string | null; session_id: string | null; execution_path: string };
const attemptsOf = (taskId: string) => rig!.db.prepare("SELECT * FROM execution_attempts WHERE task_id = ? ORDER BY candidate_slot, created_at, rowid").all(taskId) as Attempt[];
const liveClaims = () => rig!.db.prepare("SELECT task_id, attempt_id FROM resource_claims WHERE resource = 'account:acct' AND released_at IS NULL").all() as { task_id: string; attempt_id: string }[];
const runsOf = (taskId: string) => rig!.db.prepare("SELECT id, assistant_id, outcome FROM runs WHERE task_id = ? ORDER BY assistant_id").all(taskId) as { id: string; assistant_id: string; outcome: string | null }[];
const pendingApproval = (runId: string) => rig!.db.prepare("SELECT provider_request_id AS id FROM approvals WHERE session_id = ? AND state = 'pending'").get(runId) as { id: string } | undefined;
const eventTypes = (taskId: string) => (rig!.db.prepare("SELECT type FROM scheduler_events WHERE task_id = ? ORDER BY id").all(taskId) as { type: string }[]).map((e) => e.type);
async function until(what: () => boolean, label: string, ms = 5000) {
  const t0 = Date.now();
  while (!what()) { if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${label}`); await new Promise((r) => setTimeout(r, 5)); }
}
const parallel = (taskId: string, assistants: string[], mode: "compare" | "race") =>
  rig!.built.app.inject({ method: "POST", url: `/api/tasks/${taskId}/parallel`, headers: rig!.auth(), payload: { assistants, mode } });
const state = (taskId: string) => rig!.built.tasks.get(taskId)!;

describe("group open (packet 2.7 step 1)", () => {
  it("with enforcement off nothing changes: both candidates start at once on compat attempts, no account, no claim", async () => {
    await boot({ enforce: false });
    const taskId = rig!.built.tasks.create({ goal: GOAL, repoPath: rig!.repo }).taskId;
    const res = await parallel(taskId, ["fake-a", "fake-c"], "compare");
    expect(res.statusCode, res.body).toBe(200);
    expect((res.json() as { runs: unknown[] }).runs).toHaveLength(2);
    expect(await rig!.built.orchestrator.waitForSettled(taskId)).toBe("WAITING_INPUT");
    expect(attemptsOf(taskId)).toEqual([
      expect.objectContaining({ kind: "candidate", candidate_slot: 1, account_key: null }),
      expect.objectContaining({ kind: "candidate", candidate_slot: 2, account_key: null }),
    ]);
    expect(liveClaims()).toEqual([]);
  });

  it("a legacy candidate that needs an account is refused at open: no provider call, nothing held, the operator decides", async () => {
    await boot();
    const spy = vi.spyOn(rig!.built.registry.adapter("fake-a" as never), "start");
    // No repository: candidates take the legacy path (the composer binds only a repository's worktrees).
    const taskId = rig!.built.tasks.create({ goal: "plan the migration" }).taskId;
    const res = await parallel(taskId, ["fake-a", "fake-c"], "compare");
    expect(res.statusCode, res.body).toBe(200);
    expect(spy).not.toHaveBeenCalled();
    expect(attemptsOf(taskId)).toEqual([
      expect.objectContaining({ kind: "candidate", candidate_slot: 1, state: "dropped", exit_proof: "never_entered", account_key: "account:acct", execution_path: "legacy", reason: expect.stringContaining("account_requires_harness") }),
      expect.objectContaining({ kind: "candidate", candidate_slot: 2, state: "dropped", exit_proof: "never_entered", reason: expect.stringContaining("account_requires_harness") }),
    ]);
    expect(liveClaims()).toEqual([]);
    // Compare, none ran: the operator decides; a race would fail.
    expect(state(taskId)).toMatchObject({ state: "WAITING_INPUT", pause_kind: "intervention_required" });
  });

  it("a legacy race where every candidate is refused fails the task", async () => {
    await boot();
    const taskId = rig!.built.tasks.create({ goal: "plan the migration" }).taskId;
    expect((await parallel(taskId, ["fake-a", "fake-c"], "race")).statusCode).toBe(200);
    expect(state(taskId).state).toBe("FAILED");
    expect(attemptsOf(taskId).map((a) => a.state)).toEqual(["dropped", "dropped"]);
  });

  it("composed candidates at limit 1: slot 1 is granted and runs, slot 2 queues with the task RUNNING, no deadlock", async () => {
    await boot();
    const taskId = rig!.built.tasks.create({ goal: `${GOAL} [FAKE:APPROVAL]`, repoPath: rig!.repo }).taskId;
    const res = await parallel(taskId, ["fake-a", "fake-c"], "compare");
    expect(res.statusCode, res.body).toBe(200);
    expect((res.json() as { runs: unknown[] }).runs).toHaveLength(1); // only the granted candidate has a session
    const [first, second] = attemptsOf(taskId);
    expect(first).toMatchObject({ kind: "candidate", candidate_slot: 1, assistant_id: "fake-a", account_key: "account:acct", execution_path: "harness", session_id: expect.any(String) });
    expect(second).toMatchObject({ kind: "candidate", candidate_slot: 2, assistant_id: "fake-c", account_key: "account:acct", state: "queued", session_id: null });
    expect(state(taskId).state).toBe("RUNNING");
    expect(liveClaims()).toEqual([{ task_id: taskId, attempt_id: first!.attempt_id }]);
    expect(rig!.db.prepare("SELECT launch_plan_json FROM execution_attempts WHERE attempt_id = ?").get(second!.attempt_id)).toEqual({ launch_plan_json: expect.stringContaining("\"mode\":\"compare\"") });
    // The queued candidate holds nothing and starts no provider while the slot is taken.
    expect(runsOf(taskId).map((r) => r.assistant_id)).toEqual(["fake-a"]);
    // The idle sweep does not drop it: while the group is open its own row is its wait.
    await rig!.built.scheduler.tick();
    expect(attemptsOf(taskId)[1]).toMatchObject({ state: "queued" });
  });
});

describe("candidate grants (packet 2.5.2 G) and group settlement (2.7 step 3)", () => {
  it("compare: the queued candidate launches from its plan when the first one's proof releases the slot, then both settle", async () => {
    await boot();
    const taskId = rig!.built.tasks.create({ goal: `${GOAL} [FAKE:APPROVAL]`, repoPath: rig!.repo }).taskId;
    const res = await parallel(taskId, ["fake-a", "fake-c"], "compare");
    const [{ runId: firstRun }] = (res.json() as { runs: Array<{ runId: string }> }).runs as [{ runId: string }];
    await until(() => pendingApproval(firstRun) !== undefined, "the first candidate to wait on its approval");
    expect(runsOf(taskId)).toHaveLength(1);

    await rig!.built.orchestrator.respondApproval(taskId, pendingApproval(firstRun)!.id, true);
    // The proof releases account A's slot; the pass grants slot 2 and launches it from the plan.
    await until(() => runsOf(taskId).length === 2, "the queued candidate to launch");
    const second = runsOf(taskId).find((r) => r.assistant_id === "fake-c")!;
    await until(() => pendingApproval(second.id) !== undefined, "the second candidate to wait on its approval");
    expect(liveClaims().length).toBe(1);
    await rig!.built.orchestrator.respondApproval(taskId, pendingApproval(second.id)!.id, true);

    expect(await rig!.built.orchestrator.waitForSettled(taskId)).toBe("WAITING_INPUT");
    expect(state(taskId).pause_kind).toBe("comparison_pending");
    await until(() => liveClaims().length === 0, "both claims to be released");
    expect(attemptsOf(taskId).map((a) => [a.candidate_slot, a.state, a.exit_proof])).toEqual([[1, "settled", "unscoped_exit"], [2, "settled", "unscoped_exit"]]);
    expect(eventTypes(taskId)).toContain("resource.claimed");
  });

  it("race: a winner drops the queued candidate (race_decided), which never launches", async () => {
    await boot();
    const taskId = rig!.built.tasks.create({ goal: `${GOAL} [FAKE:APPROVAL]`, repoPath: rig!.repo }).taskId;
    const res = await parallel(taskId, ["fake-a", "fake-c"], "race");
    const [{ runId: firstRun }] = (res.json() as { runs: Array<{ runId: string }> }).runs as [{ runId: string }];
    await until(() => pendingApproval(firstRun) !== undefined, "the first candidate to wait on its approval");
    await rig!.built.orchestrator.respondApproval(taskId, pendingApproval(firstRun)!.id, true);

    await until(() => state(taskId).state === "COMPLETED", "the race to be decided");
    await until(() => liveClaims().length === 0, "the winner's claim to be released");
    const [first, second] = attemptsOf(taskId);
    expect(first).toMatchObject({ state: "settled" });
    expect(second).toMatchObject({ state: "dropped", exit_proof: "never_entered", session_id: null, reason: "race_decided" });
    expect(runsOf(taskId).map((r) => r.assistant_id)).toEqual(["fake-a"]);
    // Nothing granted or launched it afterwards.
    await rig!.built.scheduler.tick();
    expect(runsOf(taskId)).toHaveLength(1);
  });

  it("race: a candidate that fails frees the slot, the queued one runs, and the race fails only after the last candidate is final", async () => {
    await boot();
    const taskId = rig!.built.tasks.create({ goal: `${GOAL} [FAKE:FAIL]`, repoPath: rig!.repo }).taskId;
    expect((await parallel(taskId, ["fake-a", "fake-c"], "race")).statusCode).toBe(200);
    await until(() => state(taskId).state === "FAILED", "the race to fail");
    // Both ran, in slot order: the second was not decided away while the first was still the only one that had run.
    expect(runsOf(taskId).map((r) => r.assistant_id)).toEqual(["fake-a", "fake-c"]);
    await until(() => liveClaims().length === 0, "claims released");
    expect(attemptsOf(taskId).map((a) => [a.candidate_slot, a.state])).toEqual([[1, "settled"], [2, "settled"]]);
  });

  it("a candidate refused at its deferred launch is dropped never_entered, and the compare settles on the one that ran", async () => {
    await boot();
    const taskId = rig!.built.tasks.create({ goal: `${GOAL} [FAKE:APPROVAL]`, repoPath: rig!.repo }).taskId;
    const res = await parallel(taskId, ["fake-a", "fake-c"], "compare");
    const [{ runId: firstRun }] = (res.json() as { runs: Array<{ runId: string }> }).runs as [{ runId: string }];
    await until(() => pendingApproval(firstRun) !== undefined, "the first candidate to wait on its approval");
    // fake-c leaves the account while it waits: its commit finds a changed account and refuses.
    rig!.config.accounts!.groups.acct!.members = [{ assistant: "fake-a", runAs: "plane" }];
    await rig!.built.orchestrator.respondApproval(taskId, pendingApproval(firstRun)!.id, true);

    expect(await rig!.built.orchestrator.waitForSettled(taskId)).toBe("WAITING_INPUT");
    expect(state(taskId).pause_kind).toBe("comparison_pending");
    await until(() => liveClaims().length === 0, "claims released");
    const [first, second] = attemptsOf(taskId);
    expect(first).toMatchObject({ state: "settled" });
    expect(second).toMatchObject({ state: "dropped", exit_proof: "never_entered" });
    expect(second!.reason).toMatch(/account_changed|account/);
  });

  it("cancelling the task drops the queued candidate and holds nothing", async () => {
    await boot();
    const taskId = rig!.built.tasks.create({ goal: `${GOAL} [FAKE:APPROVAL]`, repoPath: rig!.repo }).taskId;
    const res = await parallel(taskId, ["fake-a", "fake-c"], "compare");
    const [{ runId: firstRun }] = (res.json() as { runs: Array<{ runId: string }> }).runs as [{ runId: string }];
    await until(() => pendingApproval(firstRun) !== undefined, "the first candidate to wait on its approval");
    await rig!.built.orchestrator.cancelTask(taskId);
    await until(() => state(taskId).state === "CANCELLED", "the cancel");
    await rig!.built.scheduler.tick();
    await until(() => attemptsOf(taskId).every((a) => a.state === "dropped" || a.state === "settled"), "both attempts final");
    await until(() => liveClaims().length === 0, "claims released");
    expect(attemptsOf(taskId)[1]).toMatchObject({ state: "dropped", exit_proof: "never_entered", session_id: null });
    expect(runsOf(taskId)).toHaveLength(1);
  });
});

/** A task in ROUTING with its group opened through the scheduler alone: no worktree, nothing launches (the tests drive the rest). */
function openBare(mode: "compare" | "race", assistants: string[], path: "harness" | "legacy" = "harness") {
  const taskId = rig!.built.tasks.create({ goal: GOAL }).taskId;
  rig!.built.tasks.setMode(taskId, mode);
  rig!.built.tasks.transition(taskId, "ROUTING");
  const opened = rig!.db.transaction(() => rig!.built.scheduler.openGroup(taskId, assistants.map((assistantId) => ({
    assistantId, path, plan: { mode, share: assistants.length, worktree: null, routingDecisionRef: null },
  }))))();
  if (opened.outcome !== "opened") throw new Error("group not opened");
  return { taskId, slots: opened.slots };
}

describe("#315 review: the sweep and the race-settling window (B1)", () => {
  it("a sweep between the first candidate's exit and its result keeps the queued candidate, so a failing race still runs slot 2", async () => {
    await boot();
    const taskId = rig!.built.tasks.create({ goal: `${GOAL} [FAKE:FAIL]`, repoPath: rig!.repo }).taskId;
    const orig = SessionStore.prototype.terminalize;
    let fired = false; let during: Attempt[] = [];
    vi.spyOn(SessionStore.prototype, "terminalize").mockImplementation(function (this: SessionStore, ...args: Parameters<SessionStore["terminalize"]>) {
      if (!fired) {
        fired = true;
        // Provider exited, the result is not written yet (in production, verification runs in this gap).
        (rig!.built.scheduler as unknown as { releaseIdleClaims(): void }).releaseIdleClaims();
        during = attemptsOf(taskId);
      }
      return orig.apply(this, args);
    });
    expect((await parallel(taskId, ["fake-a", "fake-c"], "race")).statusCode).toBe(200);
    await until(() => state(taskId).state === "FAILED", "the race to fail");
    expect(during.map((a) => [a.candidate_slot, a.state])).toEqual([[1, "settled"], [2, "queued"]]);
    expect(runsOf(taskId).map((r) => r.assistant_id)).toEqual(["fake-a", "fake-c"]);
  });

  it("the grant pass still waits in that window: a queued candidate is alive but not grantable", () => {
    // Fixture: a race at limit 1 whose first candidate's attempt is settled with no result row.
    return (async () => {
      await boot();
      const { taskId, slots } = openBare("race", ["fake-a", "fake-c"]);
      expect(slots.map((x) => x.state)).toEqual(["held", "queued"]);
      const store = new AttemptStore(rig!.db);
      const first = slots[0]!.attemptId;
      rig!.db.prepare("INSERT INTO runs (id, task_id, assistant_id, state, session_state, started_at) VALUES ('es_fix_1', ?, 'fake-a', 'COMPLETED', 'COMPLETED', ?)").run(taskId, new Date().toISOString());
      rig!.db.prepare("UPDATE execution_attempts SET session_id = 'es_fix_1' WHERE attempt_id = ?").run(first);
      rig!.db.prepare("UPDATE execution_attempts SET state = 'live', entered_at = ?, entered_boot_id = 'FAKE-boot' WHERE attempt_id = ?").run(new Date().toISOString(), first);
      rig!.db.prepare("UPDATE execution_attempts SET state = 'settled', exit_proof = 'unscoped_exit', final_at = ? WHERE attempt_id = ?").run(new Date().toISOString(), first);
      // Settled, no result row yet: alive, not open.
      expect([store.groupAlive(taskId), store.groupOpen(taskId)]).toEqual([true, false]);
      // A persisted failure: grantable. A persisted success: no longer alive (the race is won).
      const put = (result: object) => rig!.db.prepare("INSERT OR REPLACE INTO execution_results (session_id, terminal_state, outcome, result, at) VALUES ('es_fix_1', 'COMPLETED', ?, ?, ?)")
        .run((result as { outcome: string }).outcome, JSON.stringify(result), new Date().toISOString());
      put({ outcome: "failed" });
      expect([store.groupAlive(taskId), store.groupOpen(taskId)]).toEqual([true, true]);
      put({ outcome: "completed", verification: { passed: true } });
      expect([store.groupAlive(taskId), store.groupOpen(taskId)]).toEqual([false, false]);
      put({ outcome: "completed", verification: { passed: false } });
      expect(store.groupOpen(taskId)).toBe(true); // a completed run that failed verification is not a win
    })();
  });
});

describe("#315 review: a start that throws after group open (B2)", () => {
  it("drops the candidates it granted, releases the account, settles the group and rethrows", async () => {
    await boot({ limit: 2 });
    const bridge = (rig!.built.orchestrator as unknown as { harnessBridge: { start: (...a: unknown[]) => unknown } }).harnessBridge;
    vi.spyOn(bridge, "start").mockImplementation(() => { throw new Error("FAKE-start-failure-not-real"); });
    const taskId = rig!.built.tasks.create({ goal: GOAL, repoPath: rig!.repo }).taskId;
    const res = await parallel(taskId, ["fake-a", "fake-c"], "compare");
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(liveClaims()).toEqual([]);
    expect(attemptsOf(taskId).map((a) => [a.state, a.exit_proof])).toEqual([["dropped", "never_entered"], ["dropped", "never_entered"]]);
    expect(attemptsOf(taskId)[0]!.reason).toContain("launch_failed");
    // Not left RUNNING with nothing running: a compare where none ran waits for the operator.
    expect(state(taskId)).toMatchObject({ state: "WAITING_INPUT", pause_kind: "intervention_required" });
  });

  it("a start that throws on the second candidate keeps the first one running: only candidates no session carries are dropped (M17)", async () => {
    await boot({ limit: 2 });
    const bridge = (rig!.built.orchestrator as unknown as { harnessBridge: { start: (...a: unknown[]) => unknown } }).harnessBridge;
    const real = bridge.start.bind(bridge);
    let calls = 0;
    vi.spyOn(bridge, "start").mockImplementation((...a: unknown[]) => {
      if (++calls === 2) throw new Error("FAKE-start-failure-not-real");
      return real(...a);
    });
    const taskId = rig!.built.tasks.create({ goal: `${GOAL} [FAKE:APPROVAL]`, repoPath: rig!.repo }).taskId;
    const res = await parallel(taskId, ["fake-a", "fake-c"], "compare");
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    const [first, second] = attemptsOf(taskId);
    expect(first).toMatchObject({ state: expect.stringMatching(/^(starting|live)$/), session_id: expect.any(String) });
    expect(second).toMatchObject({ state: "dropped", exit_proof: "never_entered" });
    expect(liveClaims()).toEqual([{ task_id: taskId, attempt_id: first!.attempt_id }]);
    expect(state(taskId).state).toBe("RUNNING");
    await rig!.built.orchestrator.cancelTask(taskId);
    await until(() => liveClaims().length === 0, "claims released");
  });

  it("a granted candidate has a launch deadline; one that never launches is dropped by the sweep and the group settles", async () => {
    await boot({ limit: 2 });
    const { taskId, slots } = openBare("compare", ["fake-a", "fake-c"]);
    expect(slots.map((x) => x.state)).toEqual(["held", "held"]);
    const deadlines = attemptsOf(taskId).map((a) => (a as Attempt & { deadline_at: string | null }).deadline_at);
    expect(deadlines.every((d) => typeof d === "string")).toBe(true);
    rig!.db.prepare("UPDATE execution_attempts SET deadline_at = ? WHERE task_id = ?").run(new Date(Date.now() - 1000).toISOString(), taskId);
    await rig!.built.scheduler.tick();
    await until(() => state(taskId).state !== "RUNNING", "the group to settle");
    expect(attemptsOf(taskId).map((a) => a.state)).toEqual(["dropped", "dropped"]);
    expect(liveClaims()).toEqual([]);
    expect(state(taskId)).toMatchObject({ state: "WAITING_INPUT", pause_kind: "intervention_required" });
  });
});

describe("#315 re-review: a deferred launch that fails while another candidate still runs (N7)", () => {
  it("limit 2, three race candidates: slot 3 fails at its deferred launch while slot 2 is live, and the task stays RUNNING until slot 2 settles", async () => {
    await boot({ limit: 2, third: true });
    const taskId = rig!.built.tasks.create({ goal: `${GOAL} [FAKE:APPROVAL]`, repoPath: rig!.repo }).taskId;
    const res = await parallel(taskId, ["fake-a", "fake-c", "fake-d"], "race");
    expect(res.statusCode, res.body).toBe(200);
    const runs = (res.json() as { runs: Array<{ runId: string }> }).runs;
    expect(runs).toHaveLength(2); // slots 1 and 2 hold the two account slots, slot 3 is queued

    expect(attemptsOf(taskId)[2]).toMatchObject({ state: "queued", candidate_slot: 3 });
    await until(() => pendingApproval(runs[0]!.runId) !== undefined && pendingApproval(runs[1]!.runId) !== undefined, "both live candidates to wait on their approval");
    // Slot 3's deferred launch fails in its own recompose, before any provider entry.
    const composer = (rig!.built.orchestrator as unknown as { dispatchComposer: { composeForDispatch: (...a: unknown[]) => Promise<unknown> } }).dispatchComposer;
    const real = composer.composeForDispatch.bind(composer);
    vi.spyOn(composer, "composeForDispatch").mockImplementation(async (...a: unknown[]) => {
      if ((a[0] as { assistantId: string }).assistantId === "fake-d") throw new Error("FAKE-recompose-failure-not-real");
      return real(...a);
    });
    // Slot 1 is denied, so it ends without a result and frees its slot for slot 3.
    await rig!.built.orchestrator.respondApproval(taskId, pendingApproval(runs[0]!.runId)!.id, false);
    await until(() => attemptsOf(taskId)[2]!.state === "dropped", "slot 3 to fail at its deferred launch");
    expect(attemptsOf(taskId)[2]).toMatchObject({ exit_proof: "never_entered", reason: expect.stringContaining("launch_failed") });
    // Slot 2 is still live: the dropped launch must neither fail the race nor open a comparison under it.
    expect(state(taskId).state).toBe("RUNNING");
    expect(attemptsOf(taskId)[1]!.state).not.toBe("settled");
    // When slot 2 finishes it decides the race.
    await rig!.built.orchestrator.respondApproval(taskId, pendingApproval(runs[1]!.runId)!.id, true);
    expect(await rig!.built.orchestrator.waitForSettled(taskId)).not.toBe("RUNNING");
    await until(() => liveClaims().length === 0, "claims released");
  });
});

describe("#315 review: guards whose removal broke nothing (N4)", () => {
  it("a candidate dropped while its launch awaits the recompose never starts a provider", async () => {
    await boot();
    const taskId = rig!.built.tasks.create({ goal: `${GOAL} [FAKE:APPROVAL]`, repoPath: rig!.repo }).taskId;
    const res = await parallel(taskId, ["fake-a", "fake-c"], "compare");
    const [{ runId: firstRun }] = (res.json() as { runs: Array<{ runId: string }> }).runs as [{ runId: string }];
    await until(() => pendingApproval(firstRun) !== undefined, "the first candidate to wait on its approval");
    const composer = (rig!.built.orchestrator as unknown as { dispatchComposer: { composeForDispatch: (...a: unknown[]) => Promise<unknown> } }).dispatchComposer;
    const real = composer.composeForDispatch.bind(composer);
    vi.spyOn(composer, "composeForDispatch").mockImplementation(async (...a: unknown[]) => {
      // The race is decided, the task cancelled: the held attempt is dropped while the launch awaits.
      const second = attemptsOf(taskId)[1]!;
      rig!.db.transaction(() => new AttemptStore(rig!.db).dropIfHeld(second.attempt_id, "dropped during the recompose"))();
      return real(...a);
    });
    await rig!.built.orchestrator.respondApproval(taskId, pendingApproval(firstRun)!.id, true);
    await until(() => attemptsOf(taskId)[1]!.state === "dropped", "the second candidate to be dropped");
    await new Promise((r) => setTimeout(r, 200));
    expect(runsOf(taskId).map((r) => r.assistant_id)).toEqual(["fake-a"]);
    expect(liveClaims()).toEqual([]);
  });

  it("launching a granted candidate of a group that is no longer alive drops it, without a provider", async () => {
    await boot();
    const { taskId, slots } = openBare("compare", ["fake-a"]);
    expect(slots[0]!.state).toBe("held");
    rig!.db.prepare("UPDATE tasks SET state = 'WAITING_INPUT' WHERE id = ?").run(taskId);
    await rig!.built.orchestrator.launchGrantedCandidate(slots[0]!.attemptId);
    expect(attemptsOf(taskId)[0]).toMatchObject({ state: "dropped", exit_proof: "never_entered", reason: expect.stringContaining("group_closed") });
    expect(runsOf(taskId)).toEqual([]);
    expect(liveClaims()).toEqual([]);
  });

  it("boot's account reconcile leaves a queued candidate alone: the commit decides it", async () => {
    await boot();
    const { taskId, slots } = openBare("compare", ["fake-a", "fake-c"]);
    expect(slots.map((x) => x.state)).toEqual(["held", "queued"]);
    rig!.config.accounts!.groups.acct!.members = [{ assistant: "fake-a", runAs: "plane" }]; // fake-c left the account
    (rig!.built.scheduler as unknown as { reconcileQueuedAccounts(): void }).reconcileQueuedAccounts();
    expect(attemptsOf(taskId)[1]).toMatchObject({ state: "queued" });
  });
});
