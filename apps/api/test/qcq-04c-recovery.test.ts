/**
 * qcq-04c part 3 (review packet 2.8.2): a compare or race group opened under account enforcement is
 * recovered at boot as a group, not as a single task by its latest session. A granted candidate that never
 * entered goes back to `queued`, a queued one keeps the group `RUNNING` and is granted after the barrier,
 * a race whose winner's result was persisted before the crash is decided, and the group settles once.
 * Groups are built through the scheduler alone (no worktree): what a restart leaves is written to the
 * database, then boot runs for real.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { AttemptStore, configureExitProofs, stopExitWatches } from "../src/modules/attempts.js";
import { FakeExitEvidence, setExitEvidence } from "../src/modules/exit-evidence.js";
import { bootRig, type Rig } from "./helpers/composer-cockpit.js";

let rig: Rig | undefined;
afterEach(async () => {
  if (rig) stopExitWatches(rig.db);
  await rig?.close();
  rig = undefined;
  vi.restoreAllMocks();
});

const GOAL = "Add a typed helper to the TypeScript parser module";

async function boot(opts: { limit?: number; enforce?: boolean } = {}) {
  rig = await bootRig({
    assistants: { "fake-a": { provider: "fake" }, "fake-c": { provider: "fake" } },
    configure: (c) => {
      c.accounts = { enforce: opts.enforce ?? true, defaultLimit: null, maxInheritedKeys: 3,
        groups: { acct: { provider: "fake", limit: opts.limit ?? 1, members: [{ assistant: "fake-a", runAs: "plane" }, { assistant: "fake-c", runAs: "plane" }] } } };
    },
  });
  for (const id of ["fake-a", "fake-c"]) Object.defineProperty(rig.built.registry.adapter(id as never), "scopedSpawn", { value: true });
  setExitEvidence(rig.db, new FakeExitEvidence());
  configureExitProofs(rig.db, { watchMs: 5 });
  return rig;
}

type Attempt = { attempt_id: string; kind: string; state: string; candidate_slot: number; assistant_id: string | null; exit_proof: string | null; reason: string | null; session_id: string | null };
const attemptsOf = (taskId: string) => rig!.db.prepare("SELECT * FROM execution_attempts WHERE task_id = ? ORDER BY candidate_slot, created_at, rowid").all(taskId) as Attempt[];
const liveClaims = () => rig!.db.prepare("SELECT task_id, attempt_id FROM resource_claims WHERE resource = 'account:acct' AND released_at IS NULL").all() as { task_id: string; attempt_id: string }[];
const state = (taskId: string) => rig!.built.tasks.get(taskId)!;
async function until(what: () => boolean, label: string, ms = 5000) {
  const t0 = Date.now();
  while (!what()) { if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${label}`); await new Promise((r) => setTimeout(r, 5)); }
}

function openBare(mode: "compare" | "race", assistants: string[]) {
  const taskId = rig!.built.tasks.create({ goal: GOAL }).taskId;
  rig!.built.tasks.setMode(taskId, mode);
  rig!.built.tasks.transition(taskId, "ROUTING");
  const opened = rig!.db.transaction(() => rig!.built.scheduler.openGroup(taskId, assistants.map((assistantId) => ({
    assistantId, path: "harness" as const, plan: { mode, share: assistants.length, worktree: null, routingDecisionRef: null },
  }))))();
  if (opened.outcome !== "opened") throw new Error("group not opened");
  return { taskId, slots: opened.slots };
}

/** A candidate that ran before the crash: its session ended with `outcome`, its attempt is settled, its claims released. */
function ranBefore(taskId: string, slot: number, assistantId: string, outcome: "completed" | "failed") {
  const at = new Date().toISOString();
  const attempt = attemptsOf(taskId).find((a) => a.candidate_slot === slot)!;
  const sid = `es_fix_${slot}_${taskId}`;
  rig!.db.pragma("foreign_keys = OFF"); // a Harness session row, without its request: enough for boot to see who owns the task
  rig!.db.prepare("INSERT INTO runs (id, task_id, assistant_id, state, session_state, started_at, ended_at, branch, execution_request_id) VALUES (?, ?, ?, 'COMPLETED', 'COMPLETED', ?, ?, ?, ?)").run(sid, taskId, assistantId, at, at, `fix-${slot}`, `er_${sid}`);
  rig!.db.prepare("UPDATE execution_attempts SET session_id = ?, state = 'live', entered_at = ?, entered_boot_id = 'FAKE-boot' WHERE attempt_id = ?").run(sid, at, attempt.attempt_id);
  rig!.db.prepare("INSERT INTO execution_results (session_id, terminal_state, outcome, result, at) VALUES (?, 'COMPLETED', ?, ?, ?)")
    .run(sid, outcome, JSON.stringify(outcome === "completed" ? { outcome, verification: { passed: true } } : { outcome }), at);
  rig!.db.transaction(() => { const store = new AttemptStore(rig!.db); store.finalize(store.get(attempt.attempt_id)!, "unscoped_exit", "fixture: ran before the crash"); })();
  return sid;
}

/** What a restart does, in the plane's own order: execution recovery, then the scheduler's boot. */
async function restart() {
  await rig!.built.orchestrator.reconcileOnBoot();
  await rig!.built.scheduler.reconcileOnBoot();
}

describe("group recovery at boot (packet 2.8.2)", () => {
  it("a compare with one candidate done and one queued is not failed: the queued one is granted after the barrier and the group settles on it", async () => {
    await boot();
    const { taskId, slots } = openBare("compare", ["fake-a", "fake-c"]);
    expect(slots.map((x) => x.state)).toEqual(["held", "queued"]);
    ranBefore(taskId, 1, "fake-a", "completed");
    await restart();
    // Slot 2 was granted by the pass after the barrier (the plan has no worktree, so its launch is dropped): the sweep did not drop it.
    await until(() => attemptsOf(taskId)[1]!.state === "dropped", "the queued candidate to be granted and its launch to fail");
    expect(attemptsOf(taskId)[1]).toMatchObject({ exit_proof: "never_entered", reason: expect.stringContaining("launch_failed") });
    expect(state(taskId)).toMatchObject({ state: "WAITING_INPUT", pause_kind: "comparison_pending" });
    expect(liveClaims()).toEqual([]);
  });

  it("a race whose winner's result was persisted before the crash is decided at boot: the queued candidate is dropped and the winner is merged as the comparison", async () => {
    await boot();
    const { taskId } = openBare("race", ["fake-a", "fake-c"]);
    const winner = ranBefore(taskId, 1, "fake-a", "completed");
    await restart();
    expect(state(taskId).state).toBe("COMPLETED");
    expect(rig!.db.prepare("SELECT winner_run_id, decided_by FROM comparisons WHERE task_id = ?").get(taskId)).toEqual({ winner_run_id: winner, decided_by: "race" });
    expect(attemptsOf(taskId)[1]).toMatchObject({ state: "dropped", exit_proof: "never_entered" }); // by the sweep: the race is already won
    expect(liveClaims()).toEqual([]);
  });

  it("a compare where every candidate had run settles for the comparison, not FAILED", async () => {
    await boot({ limit: 2 });
    const { taskId } = openBare("compare", ["fake-a", "fake-c"]);
    ranBefore(taskId, 1, "fake-a", "completed");
    ranBefore(taskId, 2, "fake-c", "failed");
    await restart();
    expect(state(taskId)).toMatchObject({ state: "WAITING_INPUT", pause_kind: "comparison_pending" });
    expect(liveClaims()).toEqual([]);
  });

  it("a race where every candidate had failed ends FAILED once, after boot has counted them all", async () => {
    await boot({ limit: 2 });
    const { taskId } = openBare("race", ["fake-a", "fake-c"]);
    ranBefore(taskId, 1, "fake-a", "failed");
    ranBefore(taskId, 2, "fake-c", "failed");
    await restart();
    expect(state(taskId).state).toBe("FAILED");
  });

  it("a candidate granted before the restart that never entered goes back to queued and is granted again after the barrier", async () => {
    await boot({ limit: 2 });
    const requeue = vi.spyOn(AttemptStore.prototype, "requeueNotEntered");
    const { taskId, slots } = openBare("compare", ["fake-a", "fake-c"]);
    expect(slots.map((x) => x.state)).toEqual(["held", "held"]);
    await restart();
    expect(requeue).toHaveBeenCalledTimes(2);
    // Granted again by the pass after the barrier (no worktree in the plan, so each launch is dropped); the account is free.
    await until(() => attemptsOf(taskId).every((a) => a.state === "dropped"), "both candidates to be granted again");
    expect(attemptsOf(taskId).every((a) => String(a.reason).includes("launch_failed"))).toBe(true);
    expect(liveClaims()).toEqual([]);
    expect(state(taskId)).toMatchObject({ state: "WAITING_INPUT", pause_kind: "intervention_required" }); // none ran
  });

  it("a candidate session that is still not final after recovery parks the group for the operator instead of settling it", async () => {
    await boot();
    const { taskId } = openBare("compare", ["fake-a", "fake-c"]);
    rig!.db.pragma("foreign_keys = OFF");
    rig!.db.prepare("INSERT INTO runs (id, task_id, assistant_id, state, session_state, started_at, execution_request_id) VALUES ('es_fix_open', ?, 'fake-a', 'ACTIVE', 'RESUME_OFFERED', ?, 'er_fix_open')").run(taskId, new Date().toISOString());
    await rig!.built.scheduler.reconcileOnBoot();
    expect(state(taskId)).toMatchObject({ state: "WAITING_INPUT", pause_kind: "intervention_required" });
  });

  it("a group opened with enforcement off (compat candidates, no plan) is failed at boot as it always was", async () => {
    await boot({ enforce: false });
    const taskId = rig!.built.tasks.create({ goal: GOAL }).taskId;
    rig!.built.tasks.setMode(taskId, "compare");
    rig!.built.tasks.transition(taskId, "ROUTING");
    rig!.built.tasks.transition(taskId, "RUNNING");
    const attempts = new AttemptStore(rig!.db);
    const at = new Date().toISOString();
    const attempt = rig!.db.transaction(() => attempts.createHeld({ taskId, kind: "candidate", path: "legacy", slot: 1, runAs: "plane", assistantId: "fake-a", reason: "compat: legacy start" }))();
    // A legacy candidate that was running when the plane died: a run with no end, its attempt entered.
    rig!.db.prepare("INSERT INTO runs (id, task_id, assistant_id, state, started_at) VALUES ('run_fix_legacy', ?, 'fake-a', 'ACTIVE', ?)").run(taskId, at);
    rig!.db.prepare("UPDATE execution_attempts SET state = 'live', session_id = 'run_fix_legacy', entered_at = ?, entered_boot_id = 'FAKE-boot' WHERE attempt_id = ?").run(at, attempt.attempt_id);
    await restart();
    // Not the group's comparison: a compat group has no plan, so boot fails the task as it did before enforcement existed.
    expect(state(taskId).state).toBe("FAILED");
  });
});
