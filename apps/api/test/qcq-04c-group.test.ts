/**
 * qcq-04c part 1 (review packet 2.7 steps 1 to 3, 2.5.2 G for a candidate): a compare or race group
 * opens in one transaction, a candidate is granted or queued on its own slot, a queued candidate
 * launches from its bound plan when the grant pass grants it, and the group settles on drops.
 * Enforcement on through the 2.12 seam (`config.accounts` set directly). Members spawn into a unit
 * the fake exit evidence reads, so an account claim is released by a strong proof (2.6.1).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { configureExitProofs, stopExitWatches } from "../src/modules/attempts.js";
import { FakeExitEvidence, setExitEvidence } from "../src/modules/exit-evidence.js";
import { bootRig, type Rig } from "./helpers/composer-cockpit.js";

let rig: Rig | undefined;
afterEach(async () => {
  if (rig) stopExitWatches(rig.db);
  await rig?.close();
  rig = undefined;
  vi.restoreAllMocks();
});

const CLAUDES = { "fake-a": { provider: "fake" }, "fake-c": { provider: "fake" } } as const;
const GOAL = "Add a typed helper to the TypeScript parser module";

async function boot(opts: { enforce?: boolean; limit?: number; harnessCandidates?: boolean } = {}) {
  rig = await bootRig({
    assistants: CLAUDES,
    configure: (c) => {
      c.policy.approvalMode = "prompt-on-escalation"; // `[FAKE:APPROVAL]` holds a live provider until answered
      c.accounts = { enforce: opts.enforce ?? true, defaultLimit: null, maxInheritedKeys: 3,
        groups: { acct: { provider: "fake", limit: opts.limit ?? 1, members: [{ assistant: "fake-a", runAs: "plane" }, { assistant: "fake-c", runAs: "plane" }] } } };
    },
  });
  for (const id of ["fake-a", "fake-c"]) Object.defineProperty(rig.built.registry.adapter(id as never), "scopedSpawn", { value: true });
  setExitEvidence(rig.db, new FakeExitEvidence());
  configureExitProofs(rig.db, { watchMs: 5 });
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
