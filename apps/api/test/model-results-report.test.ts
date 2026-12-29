/** The clear label in a routing decision (API 2.68), and the report that counts by it. */
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ResolvedConfig } from "../src/config.js";
import { buildModelResultsReport } from "../src/bin/model-results-report.js";
import { bootRig, type Rig, type RigOptions } from "./helpers/composer-cockpit.js";

const ID = "personal-claude";
const assistants = { [ID]: { provider: "fake", options: { harness: "claude-code", models: [{ id: "opus" }, { id: "sonnet" }] } } } as unknown as ResolvedConfig["assistants"];
// Clear, and too long to be small, so the size rule keeps it on the default model.
const CLEAR = `Fix parseDate in src/date.ts so an empty string gives null. ${"The value comes from a form field that a person may leave empty. ".repeat(8)}`;
const VAGUE = "Add a dark mode";

let rig: Rig | undefined;
afterEach(async () => { await rig?.built.orchestrator.shutdown(); await rig?.close(); rig = undefined; });
const boot = async (options: RigOptions = {}) => {
  rig = await bootRig({ enabled: true, assistants, configure: (c) => { c.execution.harnessModes.single = true; }, ...options });
  writeFileSync(join(rig.repo, "package.json"), JSON.stringify({ packageManager: "npm@10.0.0", scripts: { test: "true" } }));
  const git = (...args: string[]) => execFileSync("git", ["-C", rig!.repo, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args]);
  git("add", "-A"); git("commit", "-qm", "checks");
};
const post = async (url: string, payload: object = {}) => {
  const res = await rig!.built.app.inject({ method: "POST", url, headers: rig!.auth(), payload });
  expect(res.statusCode, res.body).toBeLessThan(300);
  return res.json();
};
const task = (goal: string, more: object = {}) => rig!.built.tasks.create({ goal, repoPath: rig!.repo, ...more }).taskId;
const explained = async (id: string) => {
  await post(`/api/tasks/${id}/route`);
  const row = rig!.db.prepare("SELECT explanation FROM routing_decisions WHERE task_id = ? ORDER BY id DESC LIMIT 1").get(id) as { explanation: string };
  return JSON.parse(row.explanation);
};
const run = async (id: string) => { await post(`/api/tasks/${id}/start`); await rig!.built.orchestrator.waitForSettled(id); };
const settle = (id: string, checks: object[] | null) => rig!.db.prepare("UPDATE verification_runs SET evaluation = ? WHERE session_id IN (SELECT id FROM runs WHERE task_id = ?)")
  .run(JSON.stringify({ passed: (checks ?? []).every((c) => (c as { status: string }).status === "passed"), checks }), id);
const check = (status: string) => ({ name: "tests", kind: "tests", required: true, status, passed: status === "passed", summary: "" });

describe("the clear label is recorded and changes no choice", () => {
  it("says a clear task would go to Sonnet, and still runs it on the default model", async () => {
    await boot();
    const e = await explained(task(CLEAR));
    expect(e.taskClear).toMatchObject({ version: "task-clear-v1", clear: true, shadow: true, wouldChoose: { selector: "sonnet", effort: "medium" }, signals: { checks: { ok: true, rule: "project-tests" } } });
    expect(e.modelSelection).toMatchObject({ selector: "opus", source: "default" });
    expect(e.taskSize).not.toHaveProperty("selector");
  });
  it("is not clear without a known project check, and keeps the label but no model for a picked one", async () => {
    await boot();
    writeFileSync(join(rig!.repo, "package.json"), "{ broken");
    expect((await explained(task(CLEAR))).taskClear).toMatchObject({ clear: false, signals: { checks: { rule: "checks-unknown" } } });
    writeFileSync(join(rig!.repo, "package.json"), "{}");
    expect((await explained(task(CLEAR))).taskClear).toMatchObject({ clear: false, signals: { checks: { rule: "no-project-check" } } });
    writeFileSync(join(rig!.repo, "package.json"), JSON.stringify({ packageManager: "npm@10.0.0", scripts: { lint: "true" } }));
    const picked = await explained(task(CLEAR, { overrides: { model: "opus" } }));
    expect(picked.taskClear.clear).toBe(true);
    expect(picked.taskClear).not.toHaveProperty("wouldChoose");
  });
});

describe("the model results report", () => {
  it("counts missions by what their first run used, and says unknown for what is missing", async () => {
    await boot();
    const [good, blocked, vague] = [task(CLEAR), task(CLEAR), task(VAGUE)];
    for (const id of [good, blocked, vague]) await run(id);
    settle(good, [check("passed")]); settle(blocked, [check("blocked")]); settle(vague, [check("failed"), check("blocked")]);
    const { db } = rig!;
    const target = db.prepare("SELECT id FROM runs WHERE task_id = ?").get(vague) as { id: string };
    db.prepare("UPDATE routing_decisions SET explanation = json_remove(explanation, '$.taskClear') WHERE task_id = ?").run(vague);
    db.prepare("UPDATE runs SET ended_at = NULL WHERE id = ?").run(target.id);
    expect(buildModelResultsReport(db, rig!.config)).toMatchObject({ missions: 2, stillRunning: 1 });
    db.prepare("UPDATE runs SET ended_at = started_at WHERE id = ?").run(target.id);

    const report = buildModelResultsReport(db, rig!.config);
    expect(report).toMatchObject({ missions: 3, stillRunning: 0, clearVersions: { "task-clear-v1": 2, unknown: 1 } });
    expect(report.rows).toHaveLength(2);
    const [clear, other] = report.rows;
    expect(clear).toMatchObject({ assistant: ID, size: "normal", clear: "clear", missions: 2, checksFirstTime: { passed: 1, couldNotRun: 1, failed: 0 }, movedUp: { missions: 0, why: {} }, reviews: { missionsReviewed: 0, findings: "unknown" } });
    expect(other).toMatchObject({ clear: "unknown", missions: 1, checksFirstTime: { failed: 1, couldNotRun: 0 }, durationMs: { median: 0, missionsUnknown: 0 } });
    expect(report.savingOnClearMissions[ID]).toMatchObject({ usdPerMission: "unknown", why: expect.stringContaining("fewer than 5") });
    expect(JSON.stringify(report)).not.toContain("parseDate");
  });

  it("shows a mission that moved up and why, with its later run counted against the first", async () => {
    await boot();
    const id = task(VAGUE);
    await run(id);
    const { db } = rig!;
    const before = buildModelResultsReport(db, rig!.config).rows[0]!;
    const [first] = db.prepare("SELECT * FROM runs WHERE task_id = ?").all(id) as Array<Record<string, unknown>>;
    // A second try, launched on a decision that moved up.
    const e = JSON.parse((db.prepare("SELECT explanation FROM routing_decisions WHERE task_id = ? ORDER BY id DESC LIMIT 1").get(id) as { explanation: string }).explanation);
    const decision = db.prepare("INSERT INTO routing_decisions (task_id, chosen_assistant_id, explanation, at) VALUES (?, ?, ?, ?)")
      .run(id, ID, JSON.stringify({ ...e, taskSize: { ...e.taskSize, size: "hard", rule: "checks-failed" } }), "2030-01-01T00:00:00.000Z").lastInsertRowid;
    const request = db.prepare("SELECT * FROM execution_requests WHERE id = ?").get(first!.execution_request_id) as Record<string, unknown>;
    const copy = (table: string, row: Record<string, unknown>) => db.prepare(`INSERT INTO ${table} (${Object.keys(row).join(",")}) VALUES (${Object.keys(row).map(() => "?").join(",")})`).run(...Object.values(row));
    copy("execution_requests", { ...request, id: "second", attempt: 2, routing_decision_ref: String(decision) });
    copy("runs", { ...first, id: "second-run", execution_request_id: "second", attempt: 2, dispatch_id: null, started_at: "2030-01-01T00:00:00.000Z", ended_at: "2030-01-01T00:01:00.000Z", usage: null });
    const [row] = buildModelResultsReport(db, rig!.config).rows;
    expect(row).toMatchObject({ size: "normal", missions: 1, movedUp: { missions: 1, why: { "checks-failed": 1 } } });
    expect(Number(row!.durationMs.median) - Number(before.durationMs.median)).toBe(60_000);
    // Its review's findings are counted by severity, and a review's own task is not a mission.
    const review = task("Review it");
    const finding = (severity: string) => ({ severity });
    copy("task_reviews", { id: "rev_1", target_task_id: id, review_task_id: review, base_sha: "a", reviewed_sha: "b", round: 1, requested_assistant_id: ID, require_independent: 0,
      implementers_json: "[]", criteria_json: "[]", prompt: "", diff_truncated: 0, state: "completed", report_json: JSON.stringify({ findings: [finding("blocking"), finding("minor"), finding("minor")] }), created_at: "2030-01-01", completed_at: "2030-01-01" });
    copy("runs", { ...first, id: "review-run", task_id: review, execution_request_id: null, dispatch_id: null });
    const after = buildModelResultsReport(db, rig!.config);
    expect(after.missions).toBe(1);
    expect(after.rows[0]!.reviews).toEqual({ missionsReviewed: 1, findings: { blocking: 1, major: 0, minor: 2 } });
    // The second run recorded no usage, so the whole mission's tokens are not known.
    expect(row!.tokens).toEqual({ median: "unknown", missionsUnknown: 1 });
  });
});
