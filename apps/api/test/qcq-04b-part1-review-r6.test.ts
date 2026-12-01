/**
 * #272 review (Codex, 2026-11-28, round 6): four failures on the lock fix. The premise "every lease
 * boot finds is a dead plane's" held, but boot itself started work between its own recovery phases.
 *
 *   1. Boot does not start work between its phases: while the entry holds boot, a released claim
 *      wakes nobody, and the next waiter starts only after every recovery has run.
 *   2. The 60 s lease and publication sweeps do not run until boot is released.
 *   3. (The pre-060 check: renewal then release, a new lease: `qcq-04b-part1-review-r5.test.ts`.)
 *   4. The boot reaper deletes a unit's tracking file only when the unit reads absent or empty, also
 *      when its stop was declined (a holder it cannot tell is dead) and when its manager is unknown.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AssistantId } from "@agent-plane/core";
import { loadConfig, type ResolvedConfig } from "../src/config.js";
import { openDb, type Db } from "../src/db/index.js";
import { stopExitWatches } from "../src/modules/attempts.js";
import { FakeExitEvidence, attemptUnit, setExitEvidence } from "../src/modules/exit-evidence.js";
import { HarnessRecovery } from "../src/modules/harness/recovery.js";
import { AGENT_UNITS_DIR } from "../src/modules/harness/provider-processes.js";
import { Scheduler } from "../src/modules/scheduler.js";
import { buildServer, type BuiltServer } from "../src/server.js";

let home: string; let db: Db; let config: ResolvedConfig; let built: BuiltServer | undefined;
const A = "fake-a" as AssistantId;
afterEach(async () => {
  vi.useRealTimers();
  if (built) { await built.orchestrator.shutdown(); await built.app.close(); built = undefined; }
  if (db?.open) { stopExitWatches(db); db.close(); }
  if (home) rmSync(home, { recursive: true, force: true });
  vi.restoreAllMocks();
});
async function boot(resources: Record<string, number> = {}, single = true) {
  home = mkdtempSync(join(tmpdir(), "qcq-04b-r272-r6-"));
  config = loadConfig({ AGENT_PLANE_HOME: home });
  config.assistants = { [A]: { provider: "fake" } };
  config.execution.harnessModes.single = single;
  config.scheduler = { ...config.scheduler, enabled: true, resources };
  db = openDb(config.dbPath); built = buildServer({ config, db });
  built.registry.init(); await built.registry.syncAll();
  return built;
}
const drain = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };
async function until(what: () => boolean, label: string, ms = 5000) {
  const start = Date.now();
  while (!what()) {
    if (Date.now() - start > ms) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe("finding 1: boot starts nothing between its own recovery phases", () => {
  it("a claim released while boot is held wakes no waiter; the waiter starts after the scheduler's boot step", async () => {
    const b = await boot({ gpu: 1 }, false);
    b.scheduler.stop(); // two schedulers on one database both hear releases
    const s = new Scheduler({ db, config, tasks: b.tasks, orchestrator: b.orchestrator, bus: b.bus, onError: () => undefined });
    const holder = b.tasks.create({ goal: "[FAKE:APPROVAL] hold the slot" }).taskId;
    s.attach(holder, { kind: "resource", resource: "gpu", units: 1, reason: "slot" });
    const waiter = b.tasks.create({ goal: "do the work" }).taskId;
    s.attach(waiter, { kind: "resource", resource: "gpu", units: 1, reason: "slot" });
    const held = new Promise<void>((resolve) => { const off = b.bus.subscribe(holder, (p) => { if (p.event?.type === "approval.requested") { off(); resolve(); } }); });
    await s.tick();
    await held;
    await drain();
    expect(b.tasks.get(waiter)!.state).toBe("WAITING_RESOURCE");

    s.holdBoot(); // what the entry does before it reconciles anything
    await s.cancel(holder); // boot recovery releasing the holder's claim
    await drain();
    // Before the fix: the waiter was woken here and started a run while boot was still reconciling.
    expect(b.tasks.get(waiter)!.state).toBe("WAITING_RESOURCE");
    expect(s.dispatches(waiter)).toHaveLength(0);

    await s.reconcileOnBoot(); // every recovery has run
    await until(() => b.tasks.get(waiter)!.state !== "WAITING_RESOURCE", "the waiter's start after boot");
    expect(s.dispatches(waiter)).toHaveLength(1);
  });
});

describe("finding 2: the 60 s sweeps wait for boot", () => {
  it("neither the lease sweep nor the publication sweep runs while boot is held", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const sweep = vi.spyOn(HarnessRecovery.prototype, "sweepExpiredLeases").mockResolvedValue([]);
    const b = await boot();
    b.holdBoot();
    vi.advanceTimersByTime(125_000);
    expect(sweep).not.toHaveBeenCalled(); // before the fix: armed in buildServer, it recovered boot's own sessions
    b.releaseBoot();
    vi.advanceTimersByTime(61_000);
    expect(sweep).toHaveBeenCalled();
  });
});

describe("finding 4: the boot reaper proves a unit gone before it forgets it", () => {
  let n = 0;
  function enteredAttempt(d: Db, over: { owner: object | null; incarnation?: { id: string; pid: number } }): string {
    const id = `att_${Math.random().toString(36).slice(2, 10)}`;
    d.prepare("INSERT OR IGNORE INTO tasks (id, goal, envelope, created_at, updated_at) VALUES ('AG-1','g','{}','t','t')").run();
    if (over.incarnation) d.prepare("INSERT OR IGNORE INTO plane_incarnations (incarnation_id, pid, proc_start, boot_id, started_at) VALUES (?, ?, NULL, 'boot-fake-1', 't')").run(over.incarnation.id, over.incarnation.pid);
    d.prepare(`INSERT INTO execution_attempts (attempt_id, task_id, kind, execution_path, candidate_slot, run_as, account_source, queue_key, state,
        entered_at, entered_boot_id, entered_incarnation, provider_unit, provider_unit_owner, provider_unit_seen_at, created_at, updated_at, reason)
      VALUES (?, 'AG-1', 'direct', 'harness', ?, 'agent', 'none', 'k', 'live', 't', 'boot-fake-1', ?, ?, ?, 't', 't', 't', 'test')`)
      .run(id, n++, over.incarnation?.id ?? null, attemptUnit(id, "agent"), over.owner ? JSON.stringify(over.owner) : null);
    return id;
  }
  async function rig() {
    const ev = new FakeExitEvidence();
    const b = await boot();
    setExitEvidence(db, ev);
    db.prepare("INSERT INTO assistants (id, provider) VALUES ('a1','fake')").run();
    const dirOf = join(config.dir, AGENT_UNITS_DIR); mkdirSync(dirOf, { recursive: true });
    return { ev, b, file: join(dirOf, "3999999") };
  }

  it("a stop declined for a holder it cannot read keeps the file until the unit reads gone", async () => {
    const { ev, b, file } = await rig();
    // The attempt's entering plane has a pid whose start time cannot be read (no procfs): it reads alive.
    ev.processes.set(424242, "unreadable");
    const id = enteredAttempt(db, { owner: { uid: 2002, user: "aos-agent-old", wrapper: "/opt/aos/aos-launch" }, incarnation: { id: "inc_gone", pid: 424242 } });
    const unit = attemptUnit(id, "agent");
    ev.ownedUnits.set(`2002:${unit}`, "populated");
    writeFileSync(file, `${id}\n`);
    await b.orchestrator.reconcileOnBoot();
    expect(ev.stopped).toEqual([]); // declined: a live-looking incarnation holds it
    expect(existsSync(file)).toBe(true); // before the fix: removed with no stop and no read
    ev.ownedUnits.set(`2002:${unit}`, "empty");
    await b.orchestrator.reconcileOnBoot();
    expect(existsSync(file)).toBe(false);
  });

  it("a unit whose manager nobody recorded is not gone because today's manager reads absent", async () => {
    const { ev, b, file } = await rig();
    const id = enteredAttempt(db, { owner: null }); // a pre-060 attempt: no recorded manager
    const unit = attemptUnit(id, "agent");
    ev.ownedUnits.set(`2002:${unit}`, "populated"); // the original manager (not today's uid 1001) still has it
    writeFileSync(file, `${id}\n`);
    await b.orchestrator.reconcileOnBoot();
    expect(existsSync(file)).toBe(true); // before the fix: today's manager said absent, so the file went
    ev.ownedUnits.set(`2002:${unit}`, "empty");
    await b.orchestrator.reconcileOnBoot();
    expect(existsSync(file)).toBe(false);
  });
});
