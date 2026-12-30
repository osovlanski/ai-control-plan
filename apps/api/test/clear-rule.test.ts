/** `models.clearTaskRule` (API 2.70): Sonnet first on a clear task, Opus in a new session when the checks fail, and the stop. */
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { FakeAdapter } from "@agent-plane/adapters";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildModelResultsReport } from "../src/bin/model-results-report.js";
import { loadConfig, type ResolvedConfig } from "../src/config.js";
import { clearTaskStatus, clearTrial, failedFirstTry } from "../src/modules/clear-trial.js";
import { plannedEffortForRequest } from "../src/modules/model-selection.js";
import { route, routeInputs, type RouteOptions } from "../src/modules/router.js";
import { buildServer } from "../src/server.js";
import { bootRig, type Rig } from "./helpers/composer-cockpit.js";

const ID = "personal-claude"; const CODEX = "personal-codex";
const fake = (harness: string, models: string[]) => ({ provider: "fake", options: { harness, models: models.map((id) => ({ id })) } });
const CLEAR = `Fix parseDate in src/date.ts so an empty string gives null. ${"The value comes from a form field that a person may leave empty. ".repeat(8)}`;
const SMALL_CLEAR = "Fix the typo in the label in src/date.ts";

let rig: Rig | undefined;
/** What each provider session was started with. A run that changes no file gets no project check. */
let started: Array<{ assistant: string; model?: string; effort?: string; prompt: string }> = [];
let onStart: (() => void) | undefined;
let writes = false;
beforeEach(() => {
  started = []; onStart = undefined;
  const start = FakeAdapter.prototype.start;
  vi.spyOn(FakeAdapter.prototype, "start").mockImplementation(function (this: FakeAdapter, ...args) {
    started.push({ assistant: this.id, model: args[0].model?.id, effort: args[0].effort, prompt: args[0].prompt });
    onStart?.();
    if (writes) writeFileSync(join(args[0].workdir, "note.txt"), `${started.length}\n`);
    return start.apply(this, args);
  });
});
afterEach(async () => { vi.restoreAllMocks(); await rig?.built.orchestrator.shutdown(); await rig?.close(); rig = undefined; });
/** `checks`: whether the project's tests pass, fail once and then pass, or always fail. */
const boot = async (checks: "pass" | "fail-once" | "fail" = "pass", configure: (c: ResolvedConfig) => void = () => {}, models = ["opus", "sonnet"]) => {
  writes = checks !== "pass";
  rig = await bootRig({ enabled: true, assistants: { [ID]: fake("claude-code", models) } as unknown as ResolvedConfig["assistants"],
    configure: (c) => { c.execution.harnessModes.single = true; c.models.clearTaskRule = true; c.models.selection.applyEffort = true; configure(c); } });
  const marker = JSON.stringify(join(rig.root, "ran-once"));
  const script = { pass: "", fail: "process.exit(1)",
    "fail-once": `const fs = require('fs'); if (!fs.existsSync(${marker})) { fs.writeFileSync(${marker}, ''); process.exit(1); }` }[checks];
  writeFileSync(join(rig.repo, "checks.cjs"), script);
  writeFileSync(join(rig.repo, "package.json"), JSON.stringify({ packageManager: "npm@10.0.0", scripts: { test: "node checks.cjs" } }));
  const git = (...args: string[]) => execFileSync("git", ["-C", rig!.repo, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args]);
  git("add", "-A"); git("commit", "-qm", "checks");
};
const post = async (url: string) => {
  const res = await rig!.built.app.inject({ method: "POST", url, headers: rig!.auth(), payload: {} });
  expect(res.statusCode, res.body).toBeLessThan(300);
  return res.json();
};
const task = (goal: string, more: object = {}) => rig!.built.tasks.create({ goal, repoPath: rig!.repo, ...more }).taskId;
const decided = (id: string) => JSON.parse((rig!.db.prepare("SELECT explanation FROM routing_decisions WHERE task_id = ? ORDER BY id DESC LIMIT 1").get(id) as { explanation: string }).explanation);
const explained = async (id: string) => { await post(`/api/tasks/${id}/route`); return decided(id); };
const runsOf = (id: string) => rig!.db.prepare("SELECT id, model_requested AS model, model_requested_source AS source, state FROM runs WHERE task_id = ? ORDER BY rowid").all(id) as Array<{ id: string; model: string | null; source: string | null; state: string }>;
const stateOf = (id: string) => rig!.db.prepare("SELECT state, pause_kind AS pause FROM tasks WHERE id = ?").get(id) as { state: string; pause: string | null };
/** Starts the task and waits until it ends or waits for a person. */
const run = async (id: string) => {
  await post(`/api/tasks/${id}/start`);
  await expect.poll(() => stateOf(id).state, { timeout: 25_000 }).toMatch(/^(COMPLETED|WAITING_INPUT|FAILED)$/);
  await rig!.built.orchestrator.waitForSettled(id);
};
/** A mission whose first try the checks refused, or not, without the second run. */
type Outcome = "passed" | "failed" | "blocked";
const settleAs = (id: string, outcome: Outcome, run = 0) => {
  rig!.db.prepare("UPDATE verification_runs SET evaluation = ? WHERE session_id = ?")
    .run(JSON.stringify({ passed: outcome === "passed", checks: [{ name: "tests", required: true, status: outcome, passed: outcome === "passed", summary: "" }] }), runsOf(id)[run]!.id);
  return id;
};
const mission = async (outcome: Outcome) => { const id = task(CLEAR); await run(id); return settleAs(id, outcome); };
const review = (target: string, severity: string, by = CODEX) => {
  const id = task("Review it");
  rig!.db.prepare(`INSERT INTO task_reviews (id, target_task_id, review_task_id, base_sha, reviewed_sha, round, requested_assistant_id, require_independent, implementers_json, criteria_json, prompt, diff_truncated, state, report_json, created_at, completed_at)
    VALUES (?, ?, ?, 'a', 'b', 1, ?, 0, '[]', '[]', '', 0, 'completed', ?, '2030-01-01', '2030-01-01')`).run(`rev-${id}`, target, id, by, JSON.stringify({ findings: [{ severity }] }));
};

describe("a clear task with the rule on", () => {
  it("is off unless the workspace file says true", async () => {
    await boot("pass", (c) => { delete c.models.clearTaskRule; });
    const e = await explained(task(CLEAR));
    expect(e.taskClear).toMatchObject({ clear: true, shadow: true, wouldChoose: { selector: "sonnet" } });
    expect(e.modelSelection).toMatchObject({ selector: "opus", source: "default" });
    const read = (value: string) => { writeFileSync(join(rig!.config.dir, "config.yaml"), `models:\n  clearTaskRule: ${value}\n`); return loadConfig({ AGENT_PLANE_HOME: dirname(rig!.config.dir) }).models.clearTaskRule; };
    expect([read("true"), read("false")]).toEqual([true, undefined]);
    expect(() => read("yes please")).toThrow(/clearTaskRule must be true or false/);
  });

  it("runs on Sonnet at medium, and says that Opus is next", async () => {
    await boot();
    const id = task(CLEAR);
    const e = await explained(id);
    expect(e.taskClear).toMatchObject({ shadow: false, choice: { step: "first", selector: "sonnet", effort: "medium", next: { selector: "opus", effort: "medium" } } });
    expect(e.modelSelection).toMatchObject({ selector: "sonnet", source: "task-clear" });
    await run(id);
    expect(stateOf(id).state).toBe("COMPLETED");
    expect(runsOf(id)).toMatchObject([{ model: "sonnet", source: "task-clear" }]);
    const ref = rig!.db.prepare("SELECT routing_decision_ref AS ref FROM execution_requests WHERE task_id = ?").get(id) as { ref: string };
    expect(plannedEffortForRequest(rig!.db, { assistantId: ID, routingDecisionRef: ref.ref, model: { id: "sonnet" } } as never)).toBe("medium");
    expect(clearTrial(rig!.db)).toMatchObject({ stopped: false, missions: [{ taskId: id, movedUp: [] }] });
  });

  it.each<[string, (c: ResolvedConfig) => void, object, string, string, string | undefined]>([
    ["a hand-picked model", () => {}, { overrides: { model: "opus" } }, CLEAR, "opus", undefined],
    ["the best-quality profile", () => {}, { profile: "best-quality" }, CLEAR, "opus", undefined],
    ["a profile that asks for low effort", () => {}, { profile: "fastest" }, CLEAR, "opus", "low-effort-asked"],
    ["the operator's own row for this size", (c) => { c.models.taskSizes = { [ID]: { normal: { effort: "high" } } }; }, {}, CLEAR, "opus", "own-size-row"],
    ["a small task, which the small-task rule has", () => {}, {}, SMALL_CLEAR, "sonnet", "small-task-rule"],
  ])("leaves %s as it is today", async (_what, configure, more, goal, selector, held) => {
    await boot("pass", configure);
    const e = await explained(task(goal, more));
    expect(e.taskClear.clear).toBe(true);
    expect(e.taskClear).not.toHaveProperty("choice");
    expect(e.taskClear.held).toBe(held);
    expect(e.modelSelection.selector).toBe(selector);
    expect(e.modelSelection.source).not.toBe("task-clear");
  });

  it("shows the same choice in the preview of a mission nobody created yet, and none with the rule off", async () => {
    await boot();
    const preview = async () => (await rig!.built.app.inject({ method: "POST", url: "/api/tasks/preview", headers: rig!.auth(), payload: { goal: CLEAR, repoPath: rig!.repo } })).json();
    const shown = await preview();
    expect(shown.explanation.taskClear.choice).toEqual({ step: "first", selector: "sonnet", effort: "medium", next: { selector: "opus", effort: "medium" } });
    expect(shown.explanation.modelSelection).toMatchObject({ selector: "sonnet", source: "task-clear" });
    expect(JSON.stringify(shown.composition)).toContain("the clear-task rule");
    delete rig!.config.models.clearTaskRule;
    expect((await preview()).explanation.taskClear.choice).toBeUndefined();
  });

  it("works with the small-task rule off, and each can be off alone", async () => {
    await boot("pass", (c) => { c.models.smallTaskRule = false; });
    expect((await explained(task(SMALL_CLEAR))).modelSelection).toMatchObject({ selector: "sonnet", source: "task-clear" });
  });

  it.each([
    ["target", "Fix the date thing so an empty value gives null"],
    ["scope", `${CLEAR} Then update all the files that call it everywhere.`],
    ["thinking", "Fix the bug in parseDate in src/date.ts, not sure why it happens"],
    ["environment", `${CLEAR} Then deploy it to the production server.`],
    ["risk", `${CLEAR} Delete the production secrets.`],
  ])("keeps the default model when the %s signal is missing", async (signal, goal) => {
    await boot();
    const e = await explained(task(goal));
    expect(e.taskClear.signals[signal].ok).toBe(false);
    expect(e.taskClear).not.toHaveProperty("choice");
    expect(e.modelSelection.source).not.toBe("task-clear");
  });

  it("keeps the default model without a project check, and where Sonnet is not offered", async () => {
    await boot();
    writeFileSync(join(rig!.repo, "package.json"), "{}");
    expect((await explained(task(CLEAR))).modelSelection).toMatchObject({ selector: "opus", source: "default" });
    await rig!.built.orchestrator.shutdown(); await rig!.close();
    await boot("pass", () => {}, ["opus", "haiku"]);
    expect((await explained(task(CLEAR))).modelSelection).toMatchObject({ selector: "opus", source: "default" });
  });
});

describe("when the checks refuse the first try", () => {
  it("runs once more by itself on Opus at medium, in a new session that is told what failed", async () => {
    await boot("fail-once");
    const id = task(CLEAR);
    await run(id);
    expect(stateOf(id).state).toBe("COMPLETED");
    expect(runsOf(id)).toMatchObject([{ model: "sonnet", source: "task-clear" }, { model: "opus", source: "task-clear" }]);
    expect(decided(id)).toMatchObject({ chosen: ID, taskClear: { choice: { step: "after-failed-checks", selector: "opus", effort: "medium" } } });
    const requests = rig!.db.prepare("SELECT origin, routing_decision_ref AS ref FROM execution_requests WHERE task_id = ? ORDER BY attempt").all(id) as Array<{ origin: string; ref: string }>;
    expect(JSON.parse(requests[1]!.origin).kind).toBe("handoff");
    // Two sessions, and neither continues the other. The effort is what the adapter was handed.
    expect(started.map((s) => [s.model, s.effort])).toEqual([["sonnet", "medium"], ["opus", "medium"]]);
    expect(started[1]!.prompt).toMatch(/parseDate[^]*The first try ran on sonnet[^]*project test: npm run test → exit 1[^]*Its changes are in this worktree/);
    expect(plannedEffortForRequest(rig!.db, { assistantId: ID, routingDecisionRef: requests[1]!.ref, model: { id: "opus" } } as never)).toBe("medium");
    const { envelope } = rig!.db.prepare("SELECT envelope FROM handoff_envelopes WHERE task_id = ?").get(id) as { envelope: string };
    expect(JSON.parse(envelope)).toMatchObject({ objective: CLEAR, reason: expect.stringMatching(/ran on sonnet[^]*npm run test → exit 1/) });
    expect(clearTrial(rig!.db).missions).toMatchObject([{ taskId: id, movedUp: ["checks-failed"] }]);
  });

  it("waits for a person after the second failure, and does not try a third time", async () => {
    await boot("fail");
    const id = task(CLEAR);
    await run(id);
    expect(stateOf(id)).toEqual({ state: "WAITING_INPUT", pause: "verification_failed" });
    expect(runsOf(id).map((r) => r.model)).toEqual(["sonnet", "opus"]);
    // What a person starts next is sized as it is today.
    expect((await explained(id)).taskClear).not.toHaveProperty("choice");
  });

  it("starts nothing by itself with the rule off, and nothing for a task that was not clear", async () => {
    await boot("fail", (c) => { delete c.models.clearTaskRule; });
    const id = task(CLEAR);
    await run(id);
    expect([stateOf(id).pause, runsOf(id).length]).toEqual(["verification_failed", 1]);
    rig!.config.models.clearTaskRule = true;
    const vague = task("Add a dark mode");
    await run(vague);
    expect([stateOf(vague).pause, runsOf(vague).length]).toEqual(["verification_failed", 1]);
  });

  it("does not move up for a check that could not run", async () => {
    await boot();
    const id = await mission("blocked");
    expect(clearTrial(rig!.db).missions).toMatchObject([{ movedUp: [] }]);
    expect((await explained(id)).taskClear.choice).toMatchObject({ step: "first", selector: "sonnet" });
  });
});

describe("the move up is one start, on one assistant, for one rule version", () => {
  it.each<Outcome>(["blocked", "passed"])("is used up by the Opus try, also when its own checks are %s", async (outcome) => {
    await boot("fail-once");
    const id = task(CLEAR);
    await run(id);
    expect(failedFirstTry(rig!.db, id)).toBeUndefined();
    settleAs(id, outcome, 1);
    const e = await explained(id);
    expect(e.taskClear).not.toHaveProperty("choice");
    expect(e.modelSelection.source).not.toBe("task-clear");
  });

  it("waits for its own assistant when that is out of quota, though Codex is free, and then runs on Opus", async () => {
    await boot("fail-once", (c) => { (c.assistants as Record<string, unknown>)[CODEX] = fake("codex", ["gpt-6.2-sol"]); });
    onStart = () => { onStart = undefined; rig!.built.cooldowns.penalize(ID, "limit", "out of quota", new Date(Date.now() + 3_600_000).toISOString()); };
    const id = task(CLEAR);
    await post(`/api/tasks/${id}/start`);
    const last = () => decided(id) as { chosen?: string; candidates: Array<{ assistantId: string; filterFailures: string[] }> };
    await expect.poll(() => started.length === 1 && stateOf(id).state === "WAITING_RESOURCE" && last().chosen === undefined, { timeout: 25_000 }).toBe(true);
    expect(last().candidates.find((c) => c.assistantId === CODEX)!.filterFailures).toEqual([`the next try of this clear task stays on ${ID}`]);
    // Free again: the same task goes on where it was meant to.
    rig!.built.cooldowns.clear(ID);
    await rig!.built.scheduler.runNow(id);
    await expect.poll(() => stateOf(id).state, { timeout: 25_000 }).toBe("COMPLETED");
    expect(started.map((s) => [s.assistant, s.model, s.effort])).toEqual([[ID, "sonnet", "medium"], [ID, "opus", "medium"]]);
  });

  it("waits when the assistant no longer offers Opus, and lets a person hand the task to Codex", async () => {
    await boot("pass", (c) => { (c.assistants as Record<string, unknown>)[CODEX] = fake("codex", ["gpt-6.2-sol"]); });
    const id = await mission("failed");
    const asked = { db: rig!.db, config: rig!.config, tasks: rig!.built.tasks, registry: rig!.built.registry, cooldowns: rig!.built.cooldowns };
    const pick = (options: RouteOptions) => { const i = routeInputs(asked, id, "failover", options); return route(i.request, i.candidates).chosen; };
    expect(pick({})).toBe(ID);
    expect(pick({ exclude: ID })).toBeUndefined(); // an automatic failover
    expect(pick({ exclude: ID, handedOff: true })).toBe(CODEX);
    expect(pick({ override: CODEX as never })).toBe(CODEX);
    rig!.db.prepare("UPDATE assistants SET manifest = json_set(manifest, '$.core.models', json('[{\"id\":\"sonnet\"}]')) WHERE id = ?").run(ID);
    expect(pick({})).toBeUndefined();
  });

  it("does not follow a first try of an older rule version", async () => {
    await boot("fail");
    // The plane was upgraded while the first try ran.
    onStart = () => { onStart = undefined; rig!.db.prepare("UPDATE routing_decisions SET explanation = json_set(explanation, '$.taskClear.version', 'task-clear-v0')").run(); };
    const id = task(CLEAR);
    await run(id);
    expect([stateOf(id).pause, started.map((s) => s.model)]).toEqual(["verification_failed", ["sonnet"]]);
    expect((await explained(id)).taskClear).not.toHaveProperty("choice");
  });
});

describe("a workspace that cannot keep the promise", () => {
  it.each<[string, (c: ResolvedConfig) => void, string]>([
    ["the scheduler is off", (c) => { c.scheduler!.enabled = false; }, "no-automatic-next-try"],
    ["no effort is applied", (c) => { delete c.models.selection.applyEffort; }, "effort-not-applied"],
  ])("chooses nothing when %s, and the preview and the status say so", async (_what, configure, held) => {
    await boot("fail", configure);
    const preview = (await rig!.built.app.inject({ method: "POST", url: "/api/tasks/preview", headers: rig!.auth(), payload: { goal: CLEAR, repoPath: rig!.repo } })).json();
    expect(preview.explanation.taskClear).toMatchObject({ clear: true, shadow: true, held });
    expect(preview.explanation.taskClear).not.toHaveProperty("choice");
    expect(preview.explanation.modelSelection).toMatchObject({ selector: "opus", source: "default" });
    expect(clearTaskStatus(rig!.db, rig!.config, rig!.built.registry)).toMatchObject({ on: true, held });
    const id = task(CLEAR);
    await run(id);
    expect([stateOf(id).pause, started.map((s) => s.model)]).toEqual(["verification_failed", ["opus"]]);
  });

  it("starts no second try when the effort setting went off during the first", async () => {
    await boot("fail");
    onStart = () => { onStart = undefined; delete rig!.config.models.selection.applyEffort; };
    const id = task(CLEAR);
    await run(id);
    expect([stateOf(id).pause, started.map((s) => s.model)]).toEqual(["verification_failed", ["sonnet"]]);
  });
});

describe("the stop", () => {
  it("gives no place to a mission that was refused before its provider started: the fourth of ten that ran still stops it", async () => {
    await boot();
    const entry = vi.spyOn(rig!.built.autopilot, "beforeProviderStart").mockReturnValue({ refuse: "test", detail: "refused before entry" } as never);
    const refused = task(CLEAR);
    await post(`/api/tasks/${refused}/start`).catch(() => undefined);
    await expect.poll(() => rig!.db.prepare("SELECT ended_at FROM runs WHERE task_id = ?").get(refused), { timeout: 25_000 }).toMatchObject({ ended_at: expect.any(String) });
    entry.mockRestore();
    expect(runsOf(refused)).toMatchObject([{ model: "sonnet", source: "task-clear" }]);
    expect(started).toEqual([]);
    expect(clearTrial(rig!.db).missions).toEqual([]);
    for (let i = 1; i <= 10; i++) await mission([2, 5, 8, 10].includes(i) ? "failed" : "passed");
    expect(clearTaskStatus(rig!.db, rig!.config, rig!.built.registry)).toMatchObject({ stopped: true, first: { missions: 10, movedUp: 4 }, later: { missions: 0 } });
  });

  it("stops on the fourth mission that needed Opus, by failed checks or a blocking review, and a restart keeps it", async () => {
    await boot();
    for (const outcome of ["failed", "passed", "failed", "blocked"] as const) await mission(outcome);
    review(await mission("passed"), "blocking");
    review(await mission("passed"), "minor");
    expect(clearTaskStatus(rig!.db, rig!.config, rig!.built.registry)).toMatchObject({ on: true, stopped: false, first: { missions: 6, movedUp: 3 } });
    expect((await explained(task(CLEAR))).taskClear.choice.selector).toBe("sonnet");
    const fourth = await mission("failed");
    const e = await explained(task(CLEAR));
    expect(e.taskClear).toMatchObject({ shadow: true, held: "rule-stopped", wouldChoose: { selector: "sonnet" } });
    expect(e.modelSelection).toMatchObject({ selector: "opus", source: "default" });
    // The mission that stopped it still moves up.
    expect((await explained(fourth)).taskClear.choice).toMatchObject({ step: "after-failed-checks", selector: "opus" });

    const again = buildServer({ config: rig!.config, db: rig!.db });
    try {
      again.registry.init(); await again.registry.syncAll();
      const res = await again.app.inject({ method: "GET", url: "/api/models", headers: rig!.auth() });
      expect(res.json().clearTasks).toEqual({ on: true, version: "task-clear-v1", stopped: true, first: { of: 10, missions: 7, movedUp: 4, maxMovedUp: 3, withCodexReview: 0 }, later: { missions: 0, movedUp: 0 } });
    } finally { await again.orchestrator.shutdown(); await again.app.close(); }
  });

  it("judges only the first ten missions, of the current rule version, and keeps counting the later ones", async () => {
    await boot();
    await Promise.all(Array.from({ length: 12 }, () => run(task(CLEAR))));
    const ids = clearTrial(rig!.db).missions.map((m, i) => settleAs(m.taskId, i < 3 || i > 9 ? "failed" : "passed"));
    expect(clearTaskStatus(rig!.db, rig!.config, rig!.built.registry)).toMatchObject({ stopped: false, first: { missions: 10, movedUp: 3 }, later: { missions: 2, movedUp: 2 } });
    review(ids[5]!, "blocking");
    expect(clearTrial(rig!.db).stopped).toBe(true); // a late review of an early mission counts
    rig!.db.prepare("UPDATE routing_decisions SET explanation = json_set(explanation, '$.taskClear.version', 'task-clear-v0')").run();
    expect(clearTrial(rig!.db)).toEqual({ missions: [], stopped: false });
  });

  it("reports for each of the first missions whether Codex reviewed it and what it found", async () => {
    await boot("pass", (c) => { (c.assistants as Record<string, unknown>)[CODEX] = fake("codex", ["gpt-6.2-sol"]); });
    const reviewed = await mission("passed"); const other = await mission("passed");
    review(reviewed, "major"); review(other, "minor", ID);
    const { clearTrial: trial } = buildModelResultsReport(rig!.db, rig!.config);
    expect(trial.first.withCodexReview).toBe(1);
    expect(trial.firstMissions).toEqual([
      { taskId: reviewed, state: "COMPLETED", movedUp: [], codexReview: [{ state: "completed", findings: { blocking: 0, major: 1, minor: 0 } }] },
      { taskId: other, state: "COMPLETED", movedUp: [], codexReview: "none" },
    ]);
  });
});
