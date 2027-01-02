/** The clear label in a routing decision (API 2.68), and the report that counts by it. */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { settleSession } from "@agent-plane/core";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import type { ResolvedConfig } from "../src/config.js";
import { earlierOf } from "../src/modules/conversations.js";
import { buildModelResultsReport, knownCost } from "../src/bin/model-results-report.js";
import { bootRig, type Rig, type RigOptions } from "./helpers/composer-cockpit.js";

const ID = "personal-claude";
const assistants = { [ID]: { provider: "fake", options: { harness: "claude-code", models: [{ id: "opus" }, { id: "sonnet" }] } } } as unknown as ResolvedConfig["assistants"];
// Clear, and too long to be small, so the size rule keeps it on the default model.
const CLEAR = `Fix parseDate in src/date.ts so an empty string gives null. ${"The value comes from a form field that a person may leave empty. ".repeat(8)}`;
const VAGUE = "Add a dark mode";

let rig: Rig | undefined;
const commit = (message: string) => {
  const git = (...args: string[]) => execFileSync("git", ["-C", rig!.repo, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args]);
  git("add", "-A"); git("commit", "-qm", message);
};
afterEach(async () => { await rig?.built.orchestrator.shutdown(); await rig?.close(); rig = undefined; });
const boot = async (options: RigOptions = {}) => {
  rig = await bootRig({ enabled: true, assistants, configure: (c) => { c.execution.harnessModes.single = true; }, ...options });
  writeFileSync(join(rig.repo, "package.json"), JSON.stringify({ packageManager: "npm@10.0.0", scripts: { test: "true" } }));
  commit("checks");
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

describe("the label changes nothing under any routing setting", () => {
  it.each<[string, RigOptions["configure"]]>([
    ["the defaults", undefined],
    ["the small-task rule off", (c) => { c.models.smallTaskRule = false; }],
    ["effort applied", (c) => { c.models.selection.applyEffort = true; }],
  ])("with %s, a clear task and the same task without a check get the same decision and approvals", async (_name, configure) => {
    await boot({ configure: (c) => { c.execution.harnessModes.single = true; configure?.(c); } });
    const decide = async (clear: boolean) => {
      // Same checks either way. Only the lockfile's missing proof takes the label away.
      if (!clear) { writeFileSync(join(rig!.repo, "package-lock.json"), "{}"); commit("lock"); }
      const id = task(CLEAR);
      const { taskClear, ...rest } = await explained(id);
      expect(taskClear.clear).toBe(clear);
      await run(id);
      const launched = rig!.db.prepare("SELECT assistant_id, model, policy FROM execution_requests WHERE task_id = ?").all(id);
      expect(launched).toHaveLength(1);
      return { modelSelection: rest.modelSelection, taskSize: rest.taskSize, chosen: rest.chosen, launched };
    };
    // The first run in a new plane gives the existing model suggestion its history, for either label.
    await decide(true);
    expect(await decide(true)).toEqual(await decide(false));
  });
});

describe("a bug described earlier in the conversation", () => {
  /** The last message of the mission's run, as an agent that only looked would write it. */
  const says = (taskId: string, text: string) => rig!.db.prepare(`INSERT INTO events (run_id, seq, ts, type, summary, payload)
    SELECT id, 9999, '2030-01-01', 'message', ?, '{}' FROM runs WHERE task_id = ? ORDER BY started_at DESC LIMIT 1`).run(text, taskId);
  it("makes the follow-up clear, and the same words alone are not", async () => {
    await boot();
    const FIX = "Fix the bug in parseDate";
    expect((await explained(task(FIX))).taskClear).toMatchObject({ clear: false, signals: { thinking: { rule: "bug-not-described" } } });
    const root = task("Check the date form, parseDate returns yesterday instead of today");
    await run(root);
    // The fake agent says "Done, change applied", so the bug may be gone.
    const maybe = await post("/api/tasks", { goal: FIX, repoPath: rig!.repo, conversationId: root });
    expect((await explained(maybe.taskId)).taskClear).toMatchObject({ clear: false, signals: { thinking: { rule: "bug-not-described" } } });
    says(root, "It reads UTC.");
    const follow = await post("/api/tasks", { goal: FIX, repoPath: rig!.repo, conversationId: root });
    const e = await explained(follow.taskId);
    expect(e.taskClear).toMatchObject({ clear: true, shadow: true, signals: { thinking: { ok: true, rule: "bug-described-earlier" } } });
    expect(e.modelSelection).toMatchObject({ selector: "opus", source: "default" });
    // That mission fixes it, so the same request again has no open bug to speak of.
    await run(follow.taskId);
    const again = await post("/api/tasks", { goal: FIX, repoPath: rig!.repo, conversationId: root });
    expect((await explained(again.taskId)).taskClear).toMatchObject({ clear: false, signals: { thinking: { rule: "bug-not-described" } } });
  });
  it("reads a stored digest back, and knows when it is not whole", () => {
    const line = "Earlier in this conversation (newest last):\n- Mission t1 · COMPLETED · fake-a · branch b\n  Asked: Why?\n  Last agent message: Because.\n- Mission t2 · WAITING_INPUT\n  Asked: And now?";
    expect(earlierOf(line)).toEqual({ whole: true, missions: [{ asked: "Why?", said: "Because.", completed: true }, { asked: "And now?", completed: false }] });
    expect(earlierOf(line.replace("- Mission t1", "(3 earlier mission(s) not shown)\n- Mission t1"))!.whole).toBe(false);
    expect(earlierOf(`${line}…`)!.whole).toBe(false);
    expect(earlierOf(null)).toBeUndefined();
  });
});

describe("whether the project's checks can run", () => {
  const checksRule = async () => (await explained(task(CLEAR))).taskClear.signals.checks;
  it("looks past time-only runs but preserves real blockers and the first successful proof", async () => {
    await boot({ configure: c => {
      c.execution.harnessModes.single = true;
      c.models.clearTaskRule = "with-checks";
      c.models.selection.applyEffort = true;
    } });
    writeFileSync(join(rig!.repo, "package-lock.json"), "{}");
    commit("lock");
    const older = task(VAGUE);
    await run(older);
    const result = (name: string, status: string, summary = "") => ({ ...check(status), checkId: "project:" + name, summary });
    const expired = result("test", "blocked", "ran out of time after 60 minutes");
    const waiting = result("test", "blocked", "other checks were still running");
    const good = result("typecheck", "passed");
    settle(older, [expired]);
    expect(await checksRule()).toMatchObject({ rule: "checks-not-proven-to-run" });
    settle(older, [result("test", "blocked", "dependencies not installed")]);
    expect(await checksRule()).toMatchObject({ rule: "checks-blocked-last-time" });
    const latest = task(VAGUE);
    await run(latest);
    settle(latest, [waiting]);
    expect(await checksRule()).toMatchObject({ rule: "checks-blocked-last-time" });
    settle(older, [good]);
    for (const checks of [[waiting], [expired], [good, expired], [result("typecheck", "failed"), expired]]) {
      settle(latest, checks);
      expect(await checksRule()).toMatchObject({ ok: true });
      expect((await explained(task(CLEAR))).modelSelection.selector).toBe("sonnet");
    }
    for (const reason of ["The package install timed out", "The frozen pnpm install failed", "unknown", ""]) {
      settle(latest, [good, result("test", "blocked", reason)]);
      expect(await checksRule()).toMatchObject({ rule: "checks-blocked-last-time" });
    }
  });
  it("wants proof when a new worktree would lack the dependencies, and reads the last run for it", async () => {
    await boot();
    writeFileSync(join(rig!.repo, "package-lock.json"), "{}");
    commit("lock");
    expect(await checksRule()).toEqual({ ok: false, rule: "checks-not-proven-to-run" });
    const id = task(VAGUE);
    await run(id);
    const project = (status: string) => ({ ...check(status), checkId: "project:tests" });
    settle(id, [project("passed")]);
    expect(await checksRule()).toEqual({ ok: true, rule: "project-tests" });
    settle(id, [project("failed")]);
    expect(await checksRule()).toEqual({ ok: true, rule: "project-tests" });
    settle(id, [project("blocked")]);
    expect(await checksRule()).toEqual({ ok: false, rule: "checks-blocked-last-time" });
    // A run that changed nothing skipped its checks and proves neither.
    settle(id, [project("skipped")]);
    expect(await checksRule()).toEqual({ ok: false, rule: "checks-not-proven-to-run" });
  });
  it("is not clear when the plane runs no project checks", async () => {
    await boot({ configure: (c) => { c.execution.harnessModes.single = false; } });
    expect(await checksRule()).toEqual({ ok: false, rule: "checks-unknown" });
  });
});

describe("the model results report", () => {
  /** Ten finished clear missions, five on each model, all with tokens and a confirmed model. */
  const tenMissions = async () => {
    await boot();
    const { db } = rig!;
    const first = task(CLEAR);
    await run(first);
    const row = db.prepare("SELECT * FROM runs WHERE task_id = ?").get(first) as Record<string, unknown>;
    const decision = db.prepare("SELECT explanation FROM routing_decisions WHERE task_id = ? ORDER BY id DESC LIMIT 1").get(first) as { explanation: string };
    const ids = [first];
    for (let i = 1; i < 10; i++) {
      const id = task(CLEAR);
      ids.push(id);
      const ref = db.prepare("INSERT INTO routing_decisions (task_id, chosen_assistant_id, explanation, at) VALUES (?, ?, ?, ?)").run(id, ID, decision.explanation, "2030-01-01T00:00:00.000Z").lastInsertRowid;
      const request = db.prepare("SELECT * FROM execution_requests WHERE id = ?").get(row.execution_request_id) as Record<string, unknown>;
      insert("execution_requests", { ...request, id: `req-${i}`, task_id: id, routing_decision_ref: String(ref) });
      insert("runs", { ...row, id: `run-${i}`, task_id: id, execution_request_id: `req-${i}`, dispatch_id: null });
    }
    ids.forEach((id, i) => { db.prepare("UPDATE runs SET model_resolved = ? WHERE task_id = ?").run(i < 5 ? "claude-sonnet-5-6" : "claude-opus-5-6", id); spend(id, i < 5 ? 1 : 3); });
    return ids;
  };
  /** What the provider reported for a mission's run: its tokens in the result, its cost on the usage event. */
  const spend = (id: string, costUsd: number | undefined, tokens = 100) => {
    const { db } = rig!;
    const r = db.prepare("SELECT id FROM runs WHERE task_id = ? AND execution_request_id IS NOT NULL").get(id) as { id: string };
    db.prepare("INSERT OR REPLACE INTO execution_results (session_id, terminal_state, outcome, result, at) VALUES (?, 'COMPLETED', 'completed', ?, '2030-01-01')")
      .run(r.id, JSON.stringify({ usage: { inputTokens: tokens, outputTokens: tokens, accounting: "cumulative" } }));
    db.prepare("DELETE FROM events WHERE run_id = ? AND type = 'usage.updated'").run(r.id);
    if (costUsd !== undefined) db.prepare("INSERT INTO events (run_id, seq, ts, type, summary, payload) VALUES (?, 9999, '2030-01-01', 'usage.updated', '', ?)").run(r.id, JSON.stringify({ costUsd }));
    return r.id;
  };
  const insert = (table: string, row: Record<string, unknown>) => rig!.db.prepare(`INSERT INTO ${table} (${Object.keys(row).join(",")}) VALUES (${Object.keys(row).map(() => "?").join(",")})`).run(...Object.values(row));
  const saving = () => buildModelResultsReport(rig!.db, rig!.config).savingOnClearMissions[ID];

  it("shows a saving only when every cost is known, of one kind, and on a confirmed model", async () => {
    const ids = await tenMissions();
    const { db } = rig!;
    expect(saving()).toEqual({ usdPerMission: 2, costMethod: "measured", missions: { sonnet: 5, other: 5 } });

    db.prepare("UPDATE runs SET model_resolved = NULL, model_requested = 'sonnet' WHERE task_id = ?").run(ids[0]);
    expect(saving()).toMatchObject({ usdPerMission: "unknown", why: "a clear mission has no confirmed model" });
    expect(buildModelResultsReport(db, rig!.config).rows).toContainEqual(expect.objectContaining({ model: "unknown", modelRequested: "sonnet", missions: 1 }));
    db.prepare("UPDATE runs SET model_resolved = 'claude-sonnet-5-6' WHERE task_id = ?").run(ids[0]);
    expect(saving()).toMatchObject({ usdPerMission: 2 });

    // Tokens without a price, or nothing at all, are an unknown cost.
    for (const tokens of [0, 100]) {
      spend(ids[0]!, undefined, tokens);
      expect(saving()).toMatchObject({ usdPerMission: "unknown", why: "a clear mission has no known cost" });
    }
    spend(ids[0]!, 1);
    expect(saving()).toMatchObject({ usdPerMission: 2 });

    // A later run whose model nobody confirmed blocks the saving, and its measured cost stays in the report.
    const later = { ...(db.prepare("SELECT * FROM runs WHERE task_id = ?").get(ids[1]) as Record<string, unknown>), id: "later", attempt: 2, started_at: "2031-01-01T00:00:00.000Z", ended_at: "2031-01-01T00:01:00.000Z", model_resolved: null, model_requested: "sonnet", execution_request_id: null };
    insert("runs", later);
    db.prepare("INSERT INTO events (run_id, seq, ts, type, summary, payload) VALUES ('later', 1, '2031-01-01', 'usage.updated', '', ?)").run(JSON.stringify({ costUsd: 1 }));
    insert("execution_results", { session_id: "later", terminal_state: "COMPLETED", outcome: "completed", at: "2031-01-01", result: JSON.stringify({ usage: { inputTokens: 5, outputTokens: 5, accounting: "cumulative" } }) });
    expect(saving()).toMatchObject({ usdPerMission: "unknown", why: "a clear mission has no confirmed model" });
    expect(buildModelResultsReport(db, rig!.config).rows.reduce((n, r) => n + (r.costUsd.methods.measured ?? 0), 0)).toBe(10);
    db.prepare("UPDATE runs SET model_resolved = 'claude-sonnet-5-6' WHERE id = 'later'").run();
    expect(saving()).toMatchObject({ usdPerMission: 1.8 });

    // A later run without a cost makes its whole mission unknown.
    insert("runs", { ...(db.prepare("SELECT * FROM runs WHERE task_id = ?").get(ids[0]) as Record<string, unknown>), id: "retry", execution_request_id: null, attempt: 2, started_at: "2031-01-01T00:00:00.000Z", ended_at: "2031-01-01T00:01:00.000Z", usage: null });
    expect(saving()).toMatchObject({ usdPerMission: "unknown", why: "a clear mission has no known cost" });
  });

  it("does not compare a measured cost with an estimated one", async () => {
    const ids = await tenMissions();
    const { db } = rig!;
    const runId = spend(ids[0]!, undefined);
    insert("usage_records", { provider: "fake", event_id: "e1", body_digest: "d", run_id: runId, session_ref: null, source: "t", assistant_id: ID, model: "claude-sonnet-5-6", accounting: "delta",
      tokens_in: 100, tokens_out: 100, cached_tokens: 0, cost_usd: null, api_equivalent_usd: 0.5, pricing_version: "v", observed_at: "2030-01-01", received_at: "2030-01-01" });
    expect(saving()).toMatchObject({ usdPerMission: "unknown", why: expect.stringContaining("not all of one kind") });
    db.prepare("UPDATE runs SET model_resolved = NULL WHERE id = ?").run(runId);
    expect(buildModelResultsReport(db, rig!.config).rows.find((r) => r.model === "unknown")!.costUsd).toEqual({ median: "unknown", missionsUnknown: 1, methods: { unknown: 1 } });
  });

  it("does not take a list price for a cost that happened", () => {
    const price = { inputPerMtok: 10, outputPerMtok: 10 } as Parameters<typeof settleSession>[0]["price"];
    const settled = (tokens: number, costUsd?: number) => settleSession({ inRun: { input: tokens, output: 0, ...(costUsd === undefined ? {} : { costUsd }) }, records: [], price });
    // Accounting itself still answers an estimated 0 here, and is not changed.
    expect(settled(0).cost).toMatchObject({ method: "estimated", usd: 0 });
    expect(knownCost(settled(0), "claude-sonnet-5-6")).toBeNull();
    expect(knownCost(settled(1_000_000), null)).toBeNull();
    expect(knownCost(settled(1_000_000), "claude-sonnet-5-6")).toEqual({ usd: 10, method: "estimated" });
    expect(knownCost(settled(0, 2), null)).toEqual({ usd: 2, method: "measured" });
    expect(knownCost(undefined, "claude-sonnet-5-6")).toBeNull();
  });

  it("reads a real database file that is opened read-only, and leaves it as it was", async () => {
    await tenMissions();
    const file = join(rig!.repo, "..", "copy.db");
    await rig!.db.backup(file);
    const digest = () => createHash("sha256").update(readFileSync(file)).digest("hex");
    const before = digest();
    const db = new Database(file, { readonly: true, fileMustExist: true });
    try { expect(buildModelResultsReport(db, rig!.config)).toMatchObject({ missions: 10 }); } finally { db.close(); }
    expect(digest()).toBe(before);
  });

  it("calls a check failed only when it is recorded as failed", async () => {
    await boot();
    const id = task(VAGUE);
    await run(id);
    const of = (checks: unknown, passed = false) => {
      rig!.db.prepare("UPDATE verification_runs SET evaluation = ? WHERE session_id IN (SELECT id FROM runs WHERE task_id = ?)").run(JSON.stringify({ passed, checks }), id);
      const [[name] = []] = Object.entries(buildModelResultsReport(rig!.db, rig!.config).rows[0]!.checksFirstTime).filter(([, n]) => n === 1);
      return name;
    };
    const bare = { name: "tests", required: true };
    expect(of([{ ...bare, status: "failed" }])).toBe("failed");
    expect(of([{ ...bare, passed: false }])).toBe("failed");
    expect(of([{ ...bare, passed: true }], true)).toBe("passed");
    expect(of([bare])).toBe("unknown");
    expect(of([bare], true)).toBe("unknown");
    expect(of(undefined)).toBe("unknown");
    expect(of([{ ...bare, status: "blocked", passed: false }])).toBe("couldNotRun");
    expect(of([{ ...bare, status: "skipped", passed: false }])).toBe("couldNotRun");
    expect(of([])).toBe("noProjectCheck");
  });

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
    expect(after.roots).toMatchObject([{ root: id, runs: 3, byRole: { work: 2, review: 1 }, inputTokens: null }]);
    const child = task("Repair CI");
    copy("mission_follow_fixes", { task_id: id, fix_task_id: child, n: 1, base_sha: "b", created_at: "2030-01-01" });
    copy("runs", { ...first, id: "ci-run", task_id: child, execution_request_id: null, dispatch_id: null, usage: null });
    db.prepare("UPDATE routing_decisions SET explanation = ? WHERE id = ?")
      .run(JSON.stringify({ taskClear: { choice: { step: "after-failed-checks" } } }), decision);
    db.prepare("UPDATE runs SET model_requested_source = 'task-clear' WHERE id = 'second-run'").run();
    expect(buildModelResultsReport(db, rig!.config).roots).toMatchObject([
      { root: id, runs: 4, byRole: { work: 2, review: 1, "ci-fix": 1 }, clearMoves: 1, costUsd: null },
    ]);
    expect(after.rows[0]!.reviews).toEqual({ missionsReviewed: 1, findings: { blocking: 1, major: 0, minor: 2 } });
    // The second run recorded no usage, so the whole mission's tokens are not known.
    expect(row!.tokens).toEqual({ median: "unknown", missionsUnknown: 1 });
  });
});
