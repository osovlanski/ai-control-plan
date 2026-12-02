/**
 * qcq-05b with the Composer on (#329 review B1, packet section 3). A composition's digest covers its registry
 * snapshot time and the operator's overrides, so a window-start recomposition days later can never equal the
 * digest confirmed at `/start`: a composed deferral is refused (`composer_not_deferrable`). A bound written
 * while the composer was off (digest null) that reaches its window after the composer was turned on is
 * `route_changed`: held for the operator, never a silent change of what runs. The stand-in Cockpit and the
 * composer are real; the recommendation is stubbed.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WindowBound } from "@agent-plane/core";
import type { TaskEstimate } from "../src/modules/run-estimate.js";
import { bootRig, reaches, type Rig } from "./helpers/composer-cockpit.js";

let rig: Rig | undefined;
// Thursday 2026-12-03 10:00 Asia/Jerusalem; the window is Sunday 19:00 to 23:00.
let instant = Date.parse("2026-12-03T08:00:00.000Z");
const now = () => new Date(instant);
const SUN_1900 = "2026-12-06T17:00:00.000Z";
const SUN_2300 = "2026-12-06T21:00:00.000Z";

afterEach(async () => {
  await rig?.close();
  rig = undefined;
  vi.restoreAllMocks();
  instant = Date.parse("2026-12-03T08:00:00.000Z");
});

async function boot() {
  rig = await bootRig({ now, assistants: { "fake-a": { provider: "fake" }, "fake-b": { provider: "fake" } }, configure: (c) => {
    c.windowing = { actOnRecommendation: true, windowMinSliceMs: 10 * 60_000 };
  } });
  vi.spyOn(rig.built.runEstimates, "forTask").mockImplementation((taskId: string, options?: { assistantId?: string }) => ({
    taskId, advisory: true, routing: { chosen: options?.assistantId ?? "fake-a", ruleFired: "test", whatIf: true },
    estimate: { estimatorVersion: "FAKE-estimator-1", evidence: { cohort: "assistant", sampleSize: 3, runIds: ["run_FAKE_1"], missing: [] } },
    recommendation: { advisory: true, action: "run-in-window", startAt: SUN_1900,
      window: { kind: "evening", start: SUN_1900, end: SUN_2300, localStart: "Sun 19:00", localEnd: "Sun 23:00" },
      expectedCompletion: null, speedWeight: 0.5, deadline: null, meetsDeadline: null, reasons: ["FAKE run-in-window"], unchanged: [] },
    policy: { timezone: "Asia/Jerusalem", eveningsAllowed: true, weekendsAllowed: false },
  }) as unknown as TaskEstimate);
  return rig;
}
const repoTask = (goal: string) => rig!.built.tasks.create({ goal, repoPath: rig!.repo }).taskId;
const start = (taskId: string, payload: Record<string, unknown>) => rig!.built.app.inject({ method: "POST", url: `/api/tasks/${taskId}/start`, headers: rig!.auth(), payload });
const ranOn = (taskId: string) => (rig!.db.prepare("SELECT assistant_id FROM runs WHERE task_id = ?").all(taskId) as { assistant_id: string }[]).map((r) => r.assistant_id);
const refusals = (taskId: string) => rig!.built.scheduler.events(taskId).filter((e) => e.type === "window.refused").map((e) => e.payload as Record<string, unknown>);

describe("qcq-05b with the Composer on", () => {
  it("a deferral is refused while the composer is on: nothing routed, composed or written", async () => {
    await boot();
    const id = repoTask("Add a typed helper to the parser module");
    const res = await start(id, { assistantId: "fake-b", deferToWindow: true });
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toMatchObject({ reason: "composer_not_deferrable" });
    expect(rig!.built.tasks.get(id)?.state).toBe("CREATED");
    expect(rig!.built.scheduler.condition(id)).toBeUndefined();
    expect(rig!.db.prepare("SELECT COUNT(*) AS n FROM composition_attempts WHERE task_id = ?").get(id)).toEqual({ n: 0 });
  });

  it("a bound confirmed with no composition reaches its window after the composer was turned on: route_changed, held, nothing runs", async () => {
    await boot();
    const id = repoTask("Add a typed helper to the parser module");
    // What a deferral made while the composer was off recorded (the plane then restarted with it on).
    const bound: WindowBound = { schemaVersion: 1, action: "run-in-window", kind: "evening", start: SUN_1900, end: SUN_2300, minSliceMs: 600_000,
      estimatorVersion: "FAKE-estimator-1", evidenceRunIds: ["run_FAKE_1"], policyHash: `sha256:${"0".repeat(64)}`, assistantId: "fake-b",
      compositionDigest: null, approvalMode: rig!.built.orchestrator.approvalModeFor(id), readOnly: false, recordedAt: now().toISOString(), replans: 0 };
    rig!.db.transaction(() => { rig!.built.scheduler.deferToWindow(id, bound); })();
    rig!.built.scheduler.deferred(id);
    instant = Date.parse(SUN_1900) + 60_000;
    const done = reaches(rig!.built, id, ["COMPLETED", "FAILED", "CANCELLED", "WAITING_INPUT"]);
    await rig!.built.scheduler.tick();
    expect(await done).toBe("WAITING_INPUT");
    expect(ranOn(id)).toEqual([]);
    expect(refusals(id)).toEqual([expect.objectContaining({ reason: "route_changed", outcome: "held", at: "route",
      detail: expect.stringMatching(/^the composition is sha256:[0-9a-f]{64}, not the confirmed none$/) })]);
  });
});
