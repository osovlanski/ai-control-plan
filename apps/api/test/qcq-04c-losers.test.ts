/**
 * qcq-04c part 2 (review packet 2.7): a decided race stops its losers. The winner's transaction drops the
 * candidates that have not entered and asks every entered one to stop (`stopping`, `stop_requested_at`),
 * keeping their claims until a proof. A loser whose provider call is unresolved reads that stop when the
 * call resolves (Harness: the runner's post-start check; legacy: the one read before the run becomes
 * active), and a legacy loser is drained by its own stream with the cancel never awaited.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { AttemptStore, configureExitProofs, stopExitWatches } from "../src/modules/attempts.js";
import { FakeExitEvidence, attemptUnit, setExitEvidence } from "../src/modules/exit-evidence.js";
import { bootRig, type Rig } from "./helpers/composer-cockpit.js";

let rig: Rig | undefined;
let evidence: FakeExitEvidence;
afterEach(async () => {
  if (rig) stopExitWatches(rig.db);
  await rig?.close();
  rig = undefined;
  vi.restoreAllMocks();
});

const GOAL = "Add a typed helper to the TypeScript parser module";

async function boot(opts: { enforce?: boolean; limit?: number; accounted?: boolean } = {}) {
  rig = await bootRig({
    assistants: { "fake-a": { provider: "fake" }, "fake-c": { provider: "fake" }, "fake-d": { provider: "fake" } },
    configure: (c) => {
      c.accounts = { enforce: opts.enforce ?? true, defaultLimit: null, maxInheritedKeys: 3,
        groups: { acct: { provider: "fake", limit: opts.limit ?? 2, members: opts.accounted === false ? [{ assistant: "fake-d", runAs: "plane" }] : [{ assistant: "fake-a", runAs: "plane" }, { assistant: "fake-c", runAs: "plane" }] } } };
    },
  });
  for (const id of ["fake-a", "fake-c"]) Object.defineProperty(rig.built.registry.adapter(id as never), "scopedSpawn", { value: true });
  evidence = new FakeExitEvidence();
  setExitEvidence(rig.db, evidence);
  configureExitProofs(rig.db, { watchMs: 5 });
  return rig;
}

type Attempt = { attempt_id: string; kind: string; state: string; candidate_slot: number; assistant_id: string | null; exit_proof: string | null; reason: string | null; session_id: string | null; stop_requested_at: string | null; execution_path: string };
const attemptsOf = (taskId: string) => rig!.db.prepare("SELECT * FROM execution_attempts WHERE task_id = ? ORDER BY candidate_slot, created_at, rowid").all(taskId) as Attempt[];
const liveClaims = () => rig!.db.prepare("SELECT task_id, attempt_id FROM resource_claims WHERE released_at IS NULL").all() as { task_id: string; attempt_id: string }[];
const runOf = (assistantId: string, taskId: string) => rig!.db.prepare("SELECT id, outcome, state, ended_at FROM runs WHERE task_id = ? AND assistant_id = ?").get(taskId, assistantId) as { id: string; outcome: string | null; state: string; ended_at: string | null } | undefined;
const state = (taskId: string) => rig!.built.tasks.get(taskId)!;
async function until(what: () => boolean, label: string, ms = 5000) {
  const t0 = Date.now();
  while (!what()) { if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${label}`); await new Promise((r) => setTimeout(r, 5)); }
}
const parallel = (taskId: string, assistants: string[], mode: "compare" | "race") =>
  rig!.built.app.inject({ method: "POST", url: `/api/tasks/${taskId}/parallel`, headers: rig!.auth(), payload: { assistants, mode } });

/** The adapter's provider call resolves only when the returned function is called: the provider is spawned, the plane has no handle. */
function holdStart(id: string): () => void {
  const adapter = rig!.built.registry.adapter(id as never);
  const real = adapter.start.bind(adapter);
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  vi.spyOn(adapter, "start").mockImplementation(async (...args: Parameters<typeof adapter.start>) => {
    const handle = await real(...args);
    await gate;
    return handle;
  });
  return release;
}

/** The adapter's stream stays quiet until its cancel is called, so the candidate cannot finish by itself. `cancelStalls`: the cancel never resolves. */
function holdStream(id: string, opts: { cancelStalls?: boolean } = {}) {
  const adapter = rig!.built.registry.adapter(id as never);
  const realEvents = adapter.events.bind(adapter);
  const realCancel = adapter.cancel.bind(adapter);
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  vi.spyOn(adapter, "events").mockImplementation((handle: Parameters<typeof adapter.events>[0]) => ({
    [Symbol.asyncIterator]: async function* () { await gate; yield* realEvents(handle); },
  }));
  const cancel = vi.spyOn(adapter, "cancel").mockImplementation(async (handle: Parameters<typeof adapter.cancel>[0]) => {
    release();
    if (opts.cancelStalls) { void realCancel(handle); await new Promise<void>(() => undefined); }
    else await realCancel(handle);
  });
  return { cancel, release };
}

describe("a decided race stops its legacy losers (packet 2.7)", () => {
  it("a loser that is live: the winner asks its attempt to stop and does not wait for its cancel; the loser's own stream is the drain", async () => {
    await boot({ enforce: false });
    const slow = holdStream("fake-c", { cancelStalls: true });
    const taskId = rig!.built.tasks.create({ goal: "plan the migration" }).taskId; // no repository: legacy candidates
    expect((await parallel(taskId, ["fake-a", "fake-c"], "race")).statusCode).toBe(200);
    // The winner finishes the race although fake-c's cancel never resolves.
    await until(() => state(taskId).state === "COMPLETED", "the race to be decided");
    expect(slow.cancel).toHaveBeenCalledTimes(1);
    expect(runOf("fake-a", taskId)).toMatchObject({ outcome: "winner" });
    expect(runOf("fake-c", taskId)).toMatchObject({ outcome: "rejected" });
    // The loser's attempt was asked to stop in the winner's decision, then closed by its own drained stream.
    await until(() => attemptsOf(taskId).every((a) => a.state === "settled"), "both attempts settled");
    const [winner, loser] = attemptsOf(taskId);
    expect(winner!.stop_requested_at).toBeNull();
    expect(loser).toMatchObject({ state: "settled", exit_proof: "stream_closed_unverified", stop_requested_at: expect.any(String) });
    expect(liveClaims()).toEqual([]);
  });

  it("a loser whose provider call is unresolved when the race is decided: the attempt is stopping, then the resolved handle is drained and cancelled without being registered", async () => {
    await boot({ enforce: false });
    const release = holdStart("fake-c");
    const adapterC = rig!.built.registry.adapter("fake-c" as never);
    const realCancel = adapterC.cancel.bind(adapterC);
    // The cancel completes only when its events are read: awaiting it would hang the start behind its own drain.
    const cancel = vi.spyOn(adapterC, "cancel").mockImplementation(async (handle: Parameters<typeof adapterC.cancel>[0]) => { void realCancel(handle); await new Promise<void>(() => undefined); });
    const taskId = rig!.built.tasks.create({ goal: "plan the migration" }).taskId;
    const route = parallel(taskId, ["fake-a", "fake-c"], "race"); // pending on fake-c's start
    await until(() => state(taskId).state === "COMPLETED", "the race to be decided");
    const loser = attemptsOf(taskId).find((a) => a.assistant_id === "fake-c")!;
    expect(loser).toMatchObject({ state: "stopping", stop_requested_at: expect.any(String), session_id: null });
    expect(cancel).not.toHaveBeenCalled(); // there is no handle to cancel yet
    release();
    expect((await route).statusCode).toBe(200);
    // The one read of the stop: the run is written rejected, bound to the attempt, never active; the stream drains.
    expect(runOf("fake-c", taskId)).toMatchObject({ outcome: "rejected" });
    await until(() => attemptsOf(taskId).find((a) => a.assistant_id === "fake-c")!.state === "settled", "the loser to settle");
    expect(attemptsOf(taskId).find((a) => a.assistant_id === "fake-c")).toMatchObject({ exit_proof: "stream_closed_unverified", session_id: runOf("fake-c", taskId)!.id });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(runOf("fake-c", taskId)!.ended_at).not.toBeNull();
    expect(state(taskId).state).toBe("COMPLETED"); // the loser never moves the task
    expect(liveClaims()).toEqual([]);
  });

  it("a race decided while the earlier candidates were starting: a candidate granted at open but dropped race_decided is never started", async () => {
    await boot({ accounted: false }); // legacy candidates with no account: held at open, started one after another
    const orchestrator = rig!.built.orchestrator;
    const real = orchestrator.startTask.bind(orchestrator);
    const taskId = rig!.built.tasks.create({ goal: "plan the migration" }).taskId;
    vi.spyOn(orchestrator, "startTask").mockImplementation(async (...args: Parameters<typeof real>) => {
      const started = await real(...args);
      if (args[1] === "fake-a") await until(() => state(taskId).state === "COMPLETED", "fake-a to win before fake-c starts");
      return started;
    });
    const startC = vi.spyOn(rig!.built.registry.adapter("fake-c" as never), "start");
    const res = await parallel(taskId, ["fake-a", "fake-c"], "race");
    expect(res.statusCode, res.body).toBe(200);
    expect(startC).not.toHaveBeenCalled();
    expect(attemptsOf(taskId).find((a) => a.assistant_id === "fake-c")).toMatchObject({ state: "dropped", exit_proof: "never_entered", reason: expect.stringContaining("race_decided") });
    expect(state(taskId).state).toBe("COMPLETED");
    await until(() => liveClaims().length === 0, "claims released");
  });

  it("the provider's stream is read before its cancel is issued: an adapter whose events() fails once cancelled still drains", async () => {
    await boot({ enforce: false });
    const release = holdStart("fake-c");
    const adapterC = rig!.built.registry.adapter("fake-c" as never);
    const realEvents = adapterC.events.bind(adapterC);
    let cancelled = false;
    const events = vi.spyOn(adapterC, "events").mockImplementation((handle: Parameters<typeof adapterC.events>[0]) => {
      if (cancelled) throw new Error("FAKE-events-after-cancel-not-real");
      return realEvents(handle);
    });
    const realCancel = adapterC.cancel.bind(adapterC);
    const cancel = vi.spyOn(adapterC, "cancel").mockImplementation(async (handle: Parameters<typeof adapterC.cancel>[0]) => { cancelled = true; await realCancel(handle); });
    const taskId = rig!.built.tasks.create({ goal: "plan the migration" }).taskId;
    const route = parallel(taskId, ["fake-a", "fake-c"], "race");
    await until(() => state(taskId).state === "COMPLETED", "the race to be decided");
    release();
    expect((await route).statusCode).toBe(200);
    await until(() => attemptsOf(taskId).find((a) => a.assistant_id === "fake-c")!.state === "settled", "the loser to settle");
    expect(events.mock.invocationCallOrder[0]!).toBeLessThan(cancel.mock.invocationCallOrder[0]!);
    // Its stream was read, not failed: no error event from the adapter.
    expect(rig!.db.prepare("SELECT 1 FROM events WHERE run_id = ? AND summary LIKE '%events-after-cancel%'").get(runOf("fake-c", taskId)!.id)).toBeUndefined();
  });

  it("a loser whose stream ends while the winner is still deciding does not decide the race again (handingOff), live or resolved late", async () => {
    for (const late of [false, true]) {
      await boot({ enforce: false });
      const slow = holdStream("fake-c");
      const releaseStart = late ? holdStart("fake-c") : () => undefined;
      const orchestrator = rig!.built.orchestrator as unknown as { finishComparison: (...a: unknown[]) => Promise<unknown> };
      const real = orchestrator.finishComparison.bind(orchestrator);
      const taskId = rig!.built.tasks.create({ goal: "plan the migration" }).taskId;
      // The decision is slow: the loser's stream ends first, with the task still RUNNING and no comparison row.
      vi.spyOn(orchestrator, "finishComparison").mockImplementation(async (...a: unknown[]) => {
        releaseStart(); // a start that was unresolved resolves now, reads the stop and drains
        await until(() => runOf("fake-c", taskId)?.ended_at != null, "the loser's stream to end");
        return real(...a);
      });
      expect((await parallel(taskId, ["fake-a", "fake-c"], "race")).statusCode).toBe(200);
      await until(() => state(taskId).state === "COMPLETED", "the race to be decided");
      expect(slow.cancel).toHaveBeenCalledTimes(1);
      expect(rig!.db.prepare("SELECT winner_run_id FROM comparisons WHERE task_id = ?").all(taskId)).toEqual([{ winner_run_id: runOf("fake-a", taskId)!.id }]);
      expect(runOf("fake-a", taskId)).toMatchObject({ outcome: "winner" });
      expect(runOf("fake-c", taskId)).toMatchObject({ outcome: "rejected" });
      await until(() => liveClaims().length === 0, "claims released");
      stopExitWatches(rig!.db); await rig!.close(); rig = undefined; vi.restoreAllMocks();
    }
  });

  it("a drained loser does not write its events into the finished task's record (the envelope), only its own run", async () => {
    await boot({ enforce: false });
    const release = holdStart("fake-c");
    const taskId = rig!.built.tasks.create({ goal: "plan the migration" }).taskId;
    const route = parallel(taskId, ["fake-a", "fake-c"], "race");
    await until(() => state(taskId).state === "COMPLETED", "the race to be decided");
    const decided = JSON.stringify(rig!.built.tasks.envelope(taskId));
    release();
    expect((await route).statusCode).toBe(200);
    await until(() => attemptsOf(taskId).find((a) => a.assistant_id === "fake-c")!.state === "settled", "the loser to settle");
    // Its stream was read and recorded against its own run, and the decided task's record is what the winner left.
    expect((rig!.db.prepare("SELECT COUNT(*) AS n FROM events WHERE run_id = ?").get(runOf("fake-c", taskId)!.id) as { n: number }).n).toBeGreaterThan(0);
    expect(JSON.stringify(rig!.built.tasks.envelope(taskId))).toBe(decided);
  });

  it("a race of three whose winner is decided while the second candidate starts answers 200 and starts no third provider", async () => {
    await boot({ enforce: false });
    const release = holdStart("fake-c");
    const startD = vi.spyOn(rig!.built.registry.adapter("fake-d" as never), "start");
    const taskId = rig!.built.tasks.create({ goal: "plan the migration" }).taskId;
    const route = parallel(taskId, ["fake-a", "fake-c", "fake-d"], "race");
    await until(() => state(taskId).state === "COMPLETED", "the race to be decided");
    release();
    const res = await route;
    expect(res.statusCode, res.body).toBe(200);
    expect(startD).not.toHaveBeenCalled();
    expect(state(taskId).state).toBe("COMPLETED");
  });

  it("only a candidate reads the stop: a direct start stopped while its call is unresolved is not a rejected loser", async () => {
    await boot({ enforce: false });
    rig!.config.execution.harnessModes.single = false; // the legacy path
    const release = holdStart("fake-a");
    const taskId = rig!.built.tasks.create({ goal: "plan the migration [FAKE:APPROVAL]" }).taskId;
    rig!.built.tasks.transition(taskId, "ROUTING");
    const start = rig!.built.orchestrator.startTask(taskId, "fake-a" as never);
    await until(() => attemptsOf(taskId).some((a) => a.state === "starting"), "the direct start to be in its provider call");
    rig!.db.transaction(() => { const store = new AttemptStore(rig!.db); store.stopTask(taskId, "task cancel"); })();
    release();
    const { runId } = await start;
    // A stopped direct start keeps the active-run path (the cancel path owns it), never the race loser's.
    expect(rig!.db.prepare("SELECT outcome FROM runs WHERE id = ?").get(runId)).toEqual({ outcome: null });
    await rig!.built.orchestrator.cancelTask(taskId);
    await until(() => liveClaims().length === 0, "claims released");
  });

  it("a loser that is not stopped runs as before: the read changes nothing for a candidate nobody asked to stop", async () => {
    await boot({ enforce: false });
    const taskId = rig!.built.tasks.create({ goal: "plan the migration" }).taskId;
    expect((await parallel(taskId, ["fake-a", "fake-c"], "compare")).statusCode).toBe(200);
    expect(await rig!.built.orchestrator.waitForSettled(taskId)).toBe("WAITING_INPUT");
    expect(["fake-a", "fake-c"].map((id) => runOf(id, taskId)?.outcome)).toEqual([null, null]);
  });
});

describe("a decided race stops its Harness losers (packet 2.7)", () => {
  it("a live loser goes stopping with its claims held until its unit empties, is cancelled, and releases at its proof", async () => {
    await boot({ limit: 2 });
    const slow = holdStream("fake-c");
    const winner = holdStream("fake-a"); // finishes only once the loser has entered its provider
    const taskId = rig!.built.tasks.create({ goal: GOAL, repoPath: rig!.repo }).taskId;
    expect((await parallel(taskId, ["fake-a", "fake-c"], "race")).statusCode).toBe(200);
    await until(() => attemptsOf(taskId).filter((a) => a.state === "live").length === 2, "both candidates to be live");
    const loser = () => attemptsOf(taskId).find((a) => a.assistant_id === "fake-c")!;
    evidence.units.set(attemptUnit(loser().attempt_id, "plane"), "populated"); // its provider process is really running
    const winnerAttempt = () => attemptsOf(taskId).find((a) => a.assistant_id === "fake-a")!;
    evidence.units.set(attemptUnit(winnerAttempt().attempt_id, "plane"), "populated"); // and the winner's has not exited yet
    winner.release();
    await until(() => state(taskId).state === "COMPLETED", "the race to be decided");
    await until(() => slow.cancel.mock.calls.length > 0, "the loser's cancel");
    // Asked to stop in the winner's decision; the process is still there, so the slot stays held.
    await new Promise((r) => setTimeout(r, 50));
    expect(loser()).toMatchObject({ state: "stopping", stop_requested_at: expect.any(String) });
    // The winner is not stopped by its own decision: its attempt waits for its own proof.
    expect(winnerAttempt()).toMatchObject({ stop_requested_at: null });
    expect(liveClaims().map((c) => c.attempt_id).sort()).toEqual([loser().attempt_id, winnerAttempt().attempt_id].sort());
    expect(rig!.db.prepare("SELECT 1 FROM scheduler_events WHERE task_id = ? AND type = 'attempt.stopping'").get(taskId)).toBeTruthy();
    evidence.units.set(attemptUnit(loser().attempt_id, "plane"), "empty"); // the proof
    evidence.units.set(attemptUnit(winnerAttempt().attempt_id, "plane"), "empty");
    await until(() => loser().state === "settled" && winnerAttempt().state === "settled", "both attempts to reach their proof");
    await until(() => liveClaims().length === 0, "claims released");
  });

  it("a loser still starting is cancelled the moment it has a handle, even when no cancel was recorded on its session", async () => {
    await boot({ limit: 2 });
    const release = holdStart("fake-c");
    const cancel = vi.spyOn(rig!.built.registry.adapter("fake-c" as never), "cancel");
    const taskId = rig!.built.tasks.create({ goal: GOAL, repoPath: rig!.repo }).taskId;
    const route = parallel(taskId, ["fake-a", "fake-c"], "race");
    await until(() => attemptsOf(taskId).some((a) => a.assistant_id === "fake-c" && a.state === "starting" && a.session_id !== null), "fake-c to be starting");
    // Only the attempt is asked to stop: the runner reads it with the session's own cancel intent.
    const loser = attemptsOf(taskId).find((a) => a.assistant_id === "fake-c")!;
    rig!.db.transaction(() => { const store = new AttemptStore(rig!.db); store.requestStop(store.get(loser.attempt_id)!, "race_decided"); })();
    expect(cancel).not.toHaveBeenCalled();
    release();
    await route;
    await until(() => cancel.mock.calls.length > 0, "the cancel to be delivered after start");
    const session = () => rig!.db.prepare("SELECT session_state FROM runs WHERE task_id = ? AND assistant_id = 'fake-c'").get(taskId) as { session_state: string };
    await until(() => session().session_state === "CANCELLED", "the loser's session to end cancelled");
    await until(() => attemptsOf(taskId).find((a) => a.assistant_id === "fake-c")!.state === "settled", "the loser to settle");
    await until(() => liveClaims().length === 0, "claims released");
    await new Promise((r) => setTimeout(r, 100)); // the runner's own settle callbacks finish before the database closes
  });
});
