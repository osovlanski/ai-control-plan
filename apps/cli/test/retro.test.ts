/**
 * G5 `aos autopilot retro`: through the bin against a real plane (seeded attempts), and the pure
 * text and citation lint. Deleting any one id from an outcome line fails the lint.
 */
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import type { AutopilotRetro } from "../../api/src/modules/autopilot-retro.js";
import { INSUFFICIENT, lintRetro, retroText } from "../src/retro.js";
import { bearer, bootPlane, type Plane } from "./helpers.js";

const run = promisify(execFile);
const bin = fileURLToPath(new URL("../bin/aos.mjs", import.meta.url));
let plane: Plane | undefined;
afterEach(async () => {
  const running = plane;
  plane = undefined;
  await running?.close();
});

function cli(running: Plane, ...args: string[]) {
  return run(process.execPath, [bin, ...args], {
    env: { ...process.env, AGENT_PLANE_HOME: running.home, AGENT_PLANE_WORKSPACE: "personal", AOS_API_URL: running.origin, AOS_CREDENTIAL_FILE: undefined },
  });
}

describe("aos autopilot retro against a real plane", () => {
  it("prints exactly 'insufficient evidence' with no attempts, then cites blocked, crashed-then-passed and cut attempts", async () => {
    const running = plane = await bootPlane();
    expect((await cli(running, "autopilot", "retro")).stdout).toBe(`${INSUFFICIENT}\n`);

    const db = running.db;
    const now = new Date();
    const at = (h: number) => new Date(now.getTime() - h * 3_600_000).toISOString();
    const seed = (id: string, item: string, state: string, reason: string | null, hoursAgo: number) => {
      const taskId = running.built.tasks.create({ goal: `retro ${item}` }).taskId;
      db.prepare(`INSERT INTO autopilot_attempts(id, item_id, attempt_no, reservation_id, reservation_sha, task_id, state, reason, runtime_budget_ms, created_at, updated_at, final_at)
        VALUES(?,?,1,?,?,?,?,?,60000,?,?,?)`).run(id, item, `R-FAKE-${id}`, "a1".repeat(20), taskId, state, reason, at(hoursAgo), at(hoursAgo - 1), at(hoursAgo - 1));
      return taskId;
    };
    const runRow = (attemptId: string, runNo: number, state: string, reason: string | null) =>
      db.prepare(`INSERT INTO acceptance_runs(id, attempt_id, run_no, sha, source_ref, state, reason, commands_json, started_at, ended_at)
        VALUES(?,?,?,?,'origin/main',?,?,'[]',?,?)`).run(`acc_${attemptId}_${runNo}`, attemptId, runNo, "b2".repeat(20), state, reason, at(1), at(1));
    const tBlocked = seed("apa_blocked", "item-a", "blocked", "approval denied", 30);
    runRow("apa_blocked", 1, "blocked", "no checkpoint SHA");
    const tCrashed = seed("apa_crashed", "item-b", "closed", null, 20);
    runRow("apa_crashed", 1, "crashed", "the plane restarted");
    runRow("apa_crashed", 2, "passed", null);
    const tCut = seed("apa_cut", "item-c", "failed", "runtime budget", 10);
    runRow("apa_cut", 1, "cut", "runtime budget");

    const text = (await cli(running, "autopilot", "retro", "--since", "2d")).stdout;
    expect(text).toContain("3 attempts (1 with a passing acceptance run), 5 non-pass outcomes in 5 reasons.");
    expect(text).toContain("Top reason: acceptance blocked: no checkpoint SHA (1), tied with 4 other reasons: no single top reason yet");
    expect(text).toContain(`[${tBlocked}/apa_blocked/1] item-a attempt 1`);
    expect(text).toContain(`[${tBlocked}/apa_blocked/-] item-a attempt 1`);
    expect(text).toContain(`[${tCrashed}/apa_crashed/1] item-b attempt 1`);
    expect(text).toContain(`[${tCut}/apa_cut/1] item-c attempt 1`);
    expect(lintRetro(text.trimEnd())).toEqual([]);

    const served = await running.built.app.inject({ method: "GET", url: `/api/autopilot/retro?since=${encodeURIComponent(at(48))}`, headers: { authorization: `Bearer ${bearer(running)}` } });
    expect(served.statusCode).toBe(200);
    const asJson = JSON.parse((await cli(running, "autopilot", "retro", "--since", at(48), "--json")).stdout) as AutopilotRetro;
    expect(asJson).toEqual({ ...served.json(), until: asJson.until });

    await expect(cli(running, "autopilot", "retro", "--since", "last week")).rejects.toMatchObject({ code: 2 });
  }, 30_000);
});

describe("retroText and lintRetro", () => {
  const retro: AutopilotRetro = {
    since: "2026-11-24T00:00:00.000Z", until: "2026-12-01T00:00:00.000Z", minimumAttempts: 3, sufficient: true, passedAttempts: 0,
    attempts: [],
    groups: [{
      source: "acceptance", state: "cut", reason: null, count: 2, outcomes: [
        { source: "acceptance", state: "cut", reason: null, itemId: "item-a", attemptNo: 1, at: "2026-11-25T00:00:00.000Z", cite: { taskId: "AG-1", attemptId: "apa_1", runNo: 2 } },
        { source: "acceptance", state: "cut", reason: null, itemId: "item-b", attemptNo: 3, at: "2026-11-26T00:00:00.000Z", cite: { taskId: null, attemptId: "apa_2", runNo: null } },
      ],
    }],
    topReason: null, topReasonTiedWith: 0,
  };
  retro.topReason = retro.sufficient ? retro.groups[0]! : null;

  it("cites every outcome and passes its own lint; a missing reason is said, not invented", () => {
    const text = retroText(retro);
    expect(text).toContain("Top reason: acceptance cut: no reason recorded (2)\n");
    expect(text).toContain("  [AG-1/apa_1/2] item-a attempt 1 · 2026-11-25T00:00:00.000Z");
    expect(text).toContain("  [-/apa_2/-] item-b attempt 3");
    expect(lintRetro(text)).toEqual([]);
  });

  it("deleting any one id from an outcome line fails the lint", () => {
    const text = retroText(retro);
    for (const broken of [
      text.replace("[AG-1/apa_1/2]", "[/apa_1/2]"),
      text.replace("[AG-1/apa_1/2]", "[AG-1//2]"),
      text.replace("[AG-1/apa_1/2]", "[AG-1/apa_1/]"),
      text.replace("[AG-1/apa_1/2] ", ""),
    ]) expect(lintRetro(broken)).toHaveLength(1);
  });

  it("insufficient evidence is the whole text", () => {
    expect(retroText({ since: "x", until: "y", minimumAttempts: 3, attempts: [], sufficient: false })).toBe("insufficient evidence");
    expect(lintRetro(INSUFFICIENT)).toEqual([]);
  });
});
