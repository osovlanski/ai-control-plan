/**
 * G5 retro follow-up: an attempt whose task failed after a session stores why, from the session's
 * stored result, instead of a bare `task failed`. No stored result keeps the bare reason.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AGENT_USER_DEFAULTS } from "../src/config.js";
import { bootRig, type Rig } from "./helpers/composer-cockpit.js";

const T0 = Date.parse("2030-01-01T23:00:00.000Z");
const MIN = 60_000;
let rig: Rig | undefined;
afterEach(async () => { await rig?.close(); rig = undefined; });

async function boot(): Promise<Rig> {
  rig = await bootRig({
    now: () => new Date(T0),
    requireRevision: true,
    assistants: { "fake-claude": { provider: "fake", options: { agentUser: true } } },
    configure: (config) => {
      const tree = join(config.dir, "..", "aos");
      mkdirSync(join(tree, "worktrees"), { recursive: true });
      mkdirSync(join(tree, "profiles"), { recursive: true });
      chmodSync(join(tree, "profiles"), 0o2750);
      config.execution.agentUser = { ...AGENT_USER_DEFAULTS, closeSchedule: join(config.dir, "test-close-windows"), profilesRoot: join(tree, "profiles"), worktreesRoot: join(tree, "worktrees") };
      config.scheduler = { ...config.scheduler!, resources: { "oci-heavy": 1 } };
    },
    autopilotHostGate: () => ({ ok: true }),
  });
  return rig;
}

let n = 0;
/** An admitted attempt moved to `running` with its task FAILED, optionally with one stored session result. */
function failedAttempt(result?: { outcome: string; body: Record<string, unknown> }): { attemptId: string; taskId: string } {
  const ap = rig!.built.autopilot;
  ap.addWindow({ opensAt: new Date(T0 - MIN).toISOString(), closesAt: new Date(T0 + 480 * MIN).toISOString(), maxItems: 3 }, "op_test");
  ap.attest({ extraUsageOff: true, autoReloadOff: true }, "op_test");
  ap.start("op_test");
  const sha = execFileSync("git", ["-C", rig!.repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const reserved = ap.reserve({ itemId: `item-${++n}`, reservationId: `res-${n}`, reservationSha: sha });
  const attempt = ap.admit(reserved.id, { goal: "cause", repoPath: rig!.repo });
  const taskId = attempt.taskId!;
  rig!.db.prepare("UPDATE autopilot_attempts SET state = 'running' WHERE id = ?").run(attempt.id);
  if (result) {
    const session = `es_cause_${n}`;
    rig!.db.prepare("INSERT INTO runs (id, task_id, assistant_id, state, session_state, started_at, ended_at) VALUES (?, ?, 'fake-claude', 'ENDED_ERROR', 'FAILED', ?, ?)")
      .run(session, taskId, new Date(T0).toISOString(), new Date(T0 + 1000).toISOString());
    rig!.db.prepare("INSERT INTO execution_results(session_id, terminal_state, outcome, result, at) VALUES (?,?,?,?,?)")
      .run(session, "FAILED", result.outcome, JSON.stringify({ schemaVersion: 1, sessionId: session, terminalState: "FAILED", outcome: result.outcome, ...result.body }), new Date(T0 + 1000).toISOString());
  }
  rig!.db.prepare("UPDATE tasks SET state = 'FAILED' WHERE id = ?").run(taskId);
  return { attemptId: attempt.id, taskId };
}

describe("failed attempt reason", () => {
  it("carries the session's failure kind and message, redacted and capped", async () => {
    await boot();
    const a = failedAttempt({ outcome: "failed", body: { failure: { kind: "provider_error", retryable: false, message: `quota\n  hit ${"x".repeat(400)}` } } });
    rig!.built.autopilot.afterSettle(a.taskId);
    const row = rig!.built.autopilot.attempt(a.attemptId)!;
    expect(row.state).toBe("failed");
    expect(row.reason).toMatch(/^task failed: provider_error: quota hit x+…$/);
    expect(row.reason!.length).toBeLessThanOrEqual("task failed: ".length + 200);
  });

  it("says a completed session failed its checks, and keeps the bare reason with no stored result", async () => {
    await boot();
    const done = failedAttempt({ outcome: "completed", body: {} });
    rig!.built.autopilot.afterSettle(done.taskId);
    expect(rig!.built.autopilot.attempt(done.attemptId)!.reason).toBe("task failed: session completed, verification did not pass");
  });

  it("no stored session result keeps exactly `task failed`", async () => {
    await boot();
    const bare = failedAttempt();
    rig!.built.autopilot.afterSettle(bare.taskId);
    expect(rig!.built.autopilot.attempt(bare.attemptId)!.reason).toBe("task failed");
  });

  it("reads the failure of a real scripted session as the provider adapter stores it", async () => {
    await boot();
    const ap = rig!.built.autopilot;
    ap.addWindow({ opensAt: new Date(T0 - MIN).toISOString(), closesAt: new Date(T0 + 480 * MIN).toISOString(), maxItems: 3 }, "op_test");
    ap.attest({ extraUsageOff: true, autoReloadOff: true }, "op_test");
    ap.start("op_test");
    const sha = execFileSync("git", ["-C", rig!.repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const reserved = ap.reserve({ itemId: "item-live", reservationId: "res-live", reservationSha: sha });
    const attempt = ap.admit(reserved.id, { goal: "Ship it [FAKE:FAIL]", repoPath: rig!.repo });
    await rig!.built.scheduler.tick();
    // The plane may retry a failed session; whatever it decides, the stored result is the real one.
    await expect.poll(() => rig!.db.prepare("SELECT 1 FROM execution_results e JOIN runs r ON r.id = e.session_id WHERE r.task_id = ?").get(attempt.taskId), { timeout: 4000 }).toBeTruthy();
    // The task then fails (as it does once the plane stops retrying): the attempt names the real cause.
    rig!.db.prepare("UPDATE autopilot_attempts SET state = 'running' WHERE id = ?").run(attempt.id);
    rig!.db.prepare("UPDATE runs SET session_state = 'FAILED' WHERE task_id = ?").run(attempt.taskId);
    rig!.db.prepare("UPDATE tasks SET state = 'FAILED' WHERE id = ?").run(attempt.taskId);
    ap.afterSettle(attempt.taskId!);
    const after = ap.attempt(attempt.id)!;
    expect(after.state).toBe("failed");
    expect(after.reason).toMatch(/^task failed: \S/);
  });
});
