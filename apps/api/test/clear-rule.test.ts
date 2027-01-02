/** `models.clearTaskRule` (API 2.70): Sonnet first on a clear task, Opus in a new session when the checks fail, and the stop. */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { FakeAdapter } from "@agent-plane/adapters";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildModelResultsReport } from "../src/bin/model-results-report.js";
import { loadConfig, type ResolvedConfig } from "../src/config.js";
import { readAdmission, recordAdmission } from "../src/db/workspace-admission.js";
import { configureExitProofs } from "../src/modules/attempts.js";
import { clearTaskStatus, clearTrial, failedFirstTry } from "../src/modules/clear-trial.js";
import { FakeExitEvidence, setExitEvidence } from "../src/modules/exit-evidence.js";
import { WorkspaceAuthority } from "../src/modules/harness/workspace-authority.js";
import { plannedEffortForRequest } from "../src/modules/model-selection.js";
import * as routing from "../src/modules/router.js";
import { route, routeInputs, type RouteOptions } from "../src/modules/router.js";
import { buildServer } from "../src/server.js";
import { bootRig, type Rig } from "./helpers/composer-cockpit.js";
import { until } from "./helpers/wait.js";

const ID = "personal-claude"; const CODEX = "personal-codex";
const fake = (harness: string, models: string[]) => ({ provider: "fake", options: { harness, models: models.map((id) => ({ id })) } });
const CLEAR = `Fix parseDate in src/date.ts so an empty string gives null. ${"The value comes from a form field that a person may leave empty. ".repeat(8)}`;
const SMALL_CLEAR = "Fix the typo in the label in src/date.ts";

let rig: Rig | undefined;
/** What each provider session was started with. A run that changes no file gets no project check. */
let started: Array<{ assistant: string; model?: string; effort?: string; prompt: string }> = [];
let onStart: ((workdir: string) => void) | undefined;
let writes = false;
beforeEach(() => {
  started = []; onStart = undefined;
  const start = FakeAdapter.prototype.start;
  vi.spyOn(FakeAdapter.prototype, "start").mockImplementation(function (this: FakeAdapter, ...args) {
    started.push({ assistant: this.id, model: args[0].model?.id, effort: args[0].effort, prompt: args[0].prompt });
    onStart?.(args[0].workdir);
    if (writes) writeFileSync(join(args[0].workdir, "note.txt"), `${started.length}\n`);
    return start.apply(this, args);
  });
});
afterEach(async () => { vi.restoreAllMocks(); await rig?.built.orchestrator.shutdown(); await rig?.built.app.close(); await rig?.close(); rig = undefined; });
/** `checks`: whether the project's tests pass, fail once and then pass, or always fail. */
const boot = async (checks: "pass" | "fail-once" | "fail" = "pass", configure: (c: ResolvedConfig) => void = () => {}, models = ["opus", "sonnet"], guarded = false) => {
  writes = checks !== "pass";
  rig = await bootRig({ enabled: true, guarded, assistants: { [ID]: fake("claude-code", models) } as unknown as ResolvedConfig["assistants"],
    configure: (c) => { c.execution.harnessModes.single = true; c.models.clearTaskRule = true; c.models.selection.applyEffort = true; configure(c); } });
  const marker = JSON.stringify(join(rig.root, "ran-once"));
  if (guarded) { move("initialize"); move("reopen"); }
  const script = { pass: "", fail: "process.exit(1)",
    "fail-once": `const fs = require('fs'); if (!fs.existsSync(${marker})) { fs.writeFileSync(${marker}, ''); process.exit(1); }` }[checks];
  writeFileSync(join(rig.repo, "checks.cjs"), script);
  writeFileSync(join(rig.repo, "package.json"), JSON.stringify({ packageManager: "npm@10.0.0", scripts: { test: "node checks.cjs" } }));
  const git = (...args: string[]) => execFileSync("git", ["-C", rig!.repo, ...args]);
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  git("add", "-A"); git("commit", "-qm", "checks");
};
let operations = 0;
/** What the workspace custodian writes. */
const move = (action: "initialize" | "close" | "settle" | "reopen") => {
  const { db, config } = rig!; const base = { workspace: config.workspace, operation: `op-${++operations}`, actor: "operator", reason: "test" };
  recordAdmission(db, action === "initialize" ? { ...base, action, prior: "open", expected: null } : { ...base, action, expected: readAdmission(db, config.workspace) });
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
    expect([read("true"), read("false"), read("with-checks")]).toEqual([true, undefined, "with-checks"]);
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

  it("keeps model-only requests on the advertising assistant and refuses a conflicting pin", async () => {
    await boot("pass", c => { (c.assistants as Record<string, unknown>)[CODEX] = fake("codex", ["gpt-6.2-sol"]); });
    const route = (model: string, assistantId?: string) => rig!.built.orchestrator.routeTask(
      task("Explain the code", { overrides: { model, assistantId } }), "intake").explanation.chosen;
    expect(route("gpt-6.2-sol")).toBe(CODEX);
    expect(route("sonnet")).toBe(ID);
    expect(route("gpt-6.2-sol", ID)).toBeFalsy();
    expect(route("private-alias", ID)).toBe(ID);
    const id = task("Explain the code", { overrides: { model: "gpt-6.2-sol" } });
    await expect(rig!.built.orchestrator.startParallel(id, [ID, CODEX] as never, "compare")).rejects.toThrow("does not advertise");
    expect(stateOf(id).state).toBe("CREATED");
    expect(started).toHaveLength(0);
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

describe("every normal task that the project's checks can judge (`with-checks`)", () => {
  const VAGUE = "Make the date screen nicer to use and handle the empty case";
  const wide = (c: ResolvedConfig) => { c.models.clearTaskRule = "with-checks"; };

  it("starts one that is not clear on Sonnet, and `true` leaves it alone", async () => {
    await boot("pass", wide);
    const e = await explained(task(VAGUE));
    expect(e.taskClear).toMatchObject({ clear: false, shadow: false, choice: { basis: "project-checks", step: "first", selector: "sonnet", effort: "medium", next: { selector: "opus", effort: "medium" } } });
    expect(e.modelSelection).toMatchObject({ selector: "sonnet", source: "task-clear" });
    expect((await explained(task(CLEAR))).taskClear.choice).toEqual({ step: "first", selector: "sonnet", effort: "medium", next: { selector: "opus", effort: "medium" } });
    rig!.config.models.clearTaskRule = true;
    expect((await explained(task(VAGUE))).modelSelection).toMatchObject({ selector: "opus", source: "default" });
  });

  it.each([
    ["a question", "What does the date screen show for an empty value, and where does it come from in general?"],
    ["hard work", "Fix the race condition between the two date workers"],
    ["work all over the project", "Change the date format everywhere in the app"],
    ["stored data", "Add a migration that changes how dates are stored"],
    ["high risk", "Change the date screen and delete the production secrets"],
    ["work outside the repository", "Change the date screen and deploy it to the production server"],
  ])("leaves %s on the usual model", async (_what, goal) => {
    await boot("pass", wide);
    const e = await explained(task(goal));
    expect(e.taskClear).not.toHaveProperty("choice");
    expect(e.modelSelection.source).not.toBe("task-clear");
  });

  it("leaves a project without checks and a hand-picked model", async () => {
    await boot("pass", wide);
    expect((await explained(task(VAGUE, { overrides: { model: "opus" } }))).taskClear).not.toHaveProperty("choice");
    writeFileSync(join(rig!.repo, "package.json"), "{}");
    expect((await explained(task(VAGUE))).modelSelection).toMatchObject({ selector: "opus", source: "default" });
  });

  it("moves to Opus by itself when the checks fail, and counts apart from the clear tasks", async () => {
    await boot("fail-once", wide);
    const id = task(VAGUE);
    await run(id);
    expect(stateOf(id).state).toBe("COMPLETED");
    expect(runsOf(id)).toMatchObject([{ model: "sonnet", source: "task-clear" }, { model: "opus", source: "task-clear" }]);
    expect(clearTrial(rig!.db).missions).toEqual([]);
    expect(clearTrial(rig!.db, "project-checks").missions).toMatchObject([{ taskId: id, movedUp: ["checks-failed"] }]);
    expect(clearTaskStatus(rig!.db, rig!.config, rig!.built.registry)).toMatchObject({ on: true, stopped: false, first: { missions: 0 }, withChecks: { on: true, stopped: false, first: { missions: 1, movedUp: 1 } } });
    expect(buildModelResultsReport(rig!.db, rig!.config).clearTrial).toMatchObject({ firstMissions: [], withChecks: { firstMissions: [{ taskId: id }] } });
  });

  it.each([true, false])("only a completed failure earns one Opus retry when the next check times out (failure=%s)", async (failed) => {
    await boot(failed ? "fail-once" : "pass", wide);
    writes = true;
    writeFileSync(join(rig!.repo, "package.json"), JSON.stringify({ packageManager: "npm@10.0.0",
      scripts: { typecheck: "node checks.cjs", lint: "true", test: "true" } }));
    execFileSync("git", ["-C", rig!.repo, "commit", "-am", "three checks"]);
    const command = WorkspaceAuthority.prototype.runCommand;
    let checking = false;
    vi.spyOn(WorkspaceAuthority.prototype, "runCommand")
      .mockImplementationOnce(function (this: WorkspaceAuthority, spec) {
        // Exercise a real command exit, advancing only the suite timer during the next check.
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        return command.call(this, spec);
      })
      .mockImplementationOnce(({ signal }) => new Promise((_, reject) => {
        checking = true;
        signal!.addEventListener("abort", () => reject(new Error("stopped")));
      }));
    const id = task(VAGUE);
    try {
      await post(`/api/tasks/${id}/start`);
      await until(() => checking, "second check on Sonnet");
      vi.advanceTimersByTime(3_600_000);
    } finally {
      vi.useRealTimers();
    }
    await expect.poll(() => stateOf(id).state, { timeout: 25_000 }).toMatch(/^(COMPLETED|WAITING_INPUT|FAILED)$/);
    await rig!.built.orchestrator.waitForSettled(id);
    const runs = runsOf(id);
    const saved = rig!.db.prepare("SELECT evaluation FROM verification_runs WHERE session_id=? AND state='completed'").pluck().get(runs[0]!.id) as string;
    expect(JSON.parse(saved).checks).toMatchObject([
      { required: true, status: failed ? "failed" : "passed" },
      { status: "blocked", summary: "ran out of time after 60 minutes" },
      { status: "blocked", summary: "ran out of time after 60 minutes" },
    ]);
    expect(started.map(s => s.model)).toEqual(failed ? ["sonnet", "opus"] : ["sonnet"]);
    expect(runs.map(r => r.model)).toEqual(started.map(s => s.model));
    if (failed) expect(stateOf(id).state).toBe("COMPLETED");
    else expect(stateOf(id)).toEqual({ state: "WAITING_INPUT", pause: "verification_failed" });
  });

  it("does not move up when the setting went back to clear tasks only", async () => {
    await boot("fail", wide);
    onStart = () => { rig!.config.models.clearTaskRule = true; };
    const id = task(VAGUE);
    await run(id);
    expect(stateOf(id).state).toBe("WAITING_INPUT");
    expect(runsOf(id)).toMatchObject([{ model: "sonnet" }]);
  });

  it("stops by itself after the fourth that needed Opus, and clear tasks go on", async () => {
    await boot("pass", wide);
    writes = true;
    for (const outcome of ["failed", "failed", "failed", "failed"] as const) { const id = task(VAGUE); await run(id); settleAs(id, outcome); }
    expect(clearTrial(rig!.db, "project-checks").stopped).toBe(true);
    const e = await explained(task(VAGUE));
    expect(e.taskClear).toMatchObject({ shadow: true, held: "rule-stopped" });
    expect(e.modelSelection).toMatchObject({ selector: "opus", source: "default" });
    expect((await explained(task(CLEAR))).modelSelection).toMatchObject({ selector: "sonnet", source: "task-clear" });
  });
});

describe("project tests with a native prerequisite", () => {
  const binary = "node_modules/fixture/addon.node";
  const manifest = JSON.stringify({ packageManager: "npm@10.0.0", scripts: { test: "node checks.cjs" } });
  const lock = '{"lockfileVersion":3}';
  const digest = (body: string) => createHash("sha256").update(body).digest("hex");
  const fixture = async (fault: "directory" | "missing" | "corrupt" | "assertion" | "import", approved = true) => {
    await boot("pass", (c) => {
      if (approved) c.policy.nativeTestDependencies = [{
        repoPath: c.repoAllowlist[0]!, binary, packageJsonSha256: digest(manifest), lockfileSha256: digest(lock),
      }];
    });
    // A real previous project check satisfies the router's lockfile hold without seeding trial rows.
    writes = true;
    const previous = task(CLEAR, { overrides: { model: "opus" } });
    await run(previous);
    expect(stateOf(previous).state).toBe("COMPLETED");
    started = [];
    const repo = rig!.repo;
    writeFileSync(join(repo, "package-lock.json"), lock);
    writeFileSync(join(repo, "package.json"), manifest);
    if (fault !== "directory") {
      mkdirSync(join(repo, "node_modules/fixture"), { recursive: true });
      writeFileSync(join(repo, "node_modules/fixture/package.json"), "{}");
      if (fault !== "missing") writeFileSync(join(repo, binary), fault === "corrupt" ? "bad" : "\x7fELF" + "0".repeat(64));
    }
    const app = fault === "assertion" || fault === "import";
    writeFileSync(join(repo, "checks.cjs"), app
      ? 'require("node:assert/strict").equal(require("./app.cjs"), 42)'
      : `require("./${binary}")`);
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args]);
    git("add", "-f", "."); git("commit", "-qm", "offline native fixture");
    if (app) onStart = (dir) => writeFileSync(join(dir, "app.cjs"), started.length === 2 ? "module.exports = 42"
      : fault === "import" ? 'require("./missing-app.cjs")' : "module.exports = 41");
  };
  const checks = (id: string) => runsOf(id).map(({ id: session }) => {
    const row = rig!.db.prepare("SELECT evaluation FROM verification_runs WHERE session_id = ?").get(session) as { evaluation: string };
    return JSON.parse(row.evaluation).checks;
  });

  it.each(["directory", "missing", "corrupt"] as const)("blocks %s without a move up or a trial failure", async (fault) => {
    await fixture(fault);
    const id = task(CLEAR);
    await run(id);
    expect(stateOf(id)).toEqual({ state: "WAITING_INPUT", pause: "verification_failed" });
    expect.soft(started.map((s) => s.model)).toEqual(["sonnet"]);
    expect.soft(checks(id)).toMatchObject([[{ checkId: "project:test", required: true, status: "blocked", passed: false }]]);
    expect.soft(clearTrial(rig!.db).missions).toMatchObject([{ taskId: id, movedUp: [] }]);
    expect(failedFirstTry(rig!.db, id)).toBeUndefined();
  });

  it.each(["explicit", "disabled"] as const)("keeps the %s model choice and blocks only the check", async (mode) => {
    await fixture("missing");
    if (mode === "disabled") delete rig!.config.models.clearTaskRule;
    const id = task(CLEAR, mode === "explicit" ? { overrides: { model: "opus" } } : {});
    await run(id);
    expect(started.map((s) => s.model)).toEqual(["opus"]);
    expect(checks(id)).toMatchObject([[{ required: true, status: "blocked" }]]);
    expect(clearTrial(rig!.db).missions).toEqual([]);
  });

  it("keeps the ordinary failure and retry for the same broken binary without operator evidence", async () => {
    await fixture("corrupt", false);
    const id = task(CLEAR);
    await run(id);
    expect(started.map((s) => s.model)).toEqual(["sonnet", "opus"]);
    expect(checks(id)).toMatchObject([[{ status: "failed" }], [{ status: "failed" }]]);
    expect(clearTrial(rig!.db).missions).toMatchObject([{ taskId: id, movedUp: ["checks-failed"] }]);
  });

  it.each(["assertion", "import"] as const)("retries an application %s failure exactly once", async (fault) => {
    await fixture(fault);
    const id = task(CLEAR);
    await run(id);
    expect(started.map((s) => s.model)).toEqual(["sonnet", "opus"]);
    expect(checks(id)).toMatchObject([[{ status: "failed" }], [{ status: "passed" }]]);
    expect(stateOf(id).state).toBe("COMPLETED");
    expect(clearTrial(rig!.db).missions).toMatchObject([{ taskId: id, movedUp: ["checks-failed"] }]);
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

  it("still retries failed checks when Git also refused the checkpoint", async () => {
    await boot("fail");
    execFileSync("git", ["-C", rig!.repo, "config", "user.name", ""]);
    const id = task(CLEAR);
    await run(id);
    expect(runsOf(id).map((r) => r.model)).toEqual(["sonnet", "opus"]);
    expect(started[1]!.prompt).toContain("project test: npm run test → exit 1");
    expect(stateOf(id)).toEqual({ state: "WAITING_INPUT", pause: "verification_failed" });
    expect(rig!.db.prepare("SELECT git_ref FROM checkpoints WHERE task_id = ? AND reason = 'completion'").all(id))
      .toEqual([{ git_ref: null }, { git_ref: null }]);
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

const proofs = () => {
  for (const a of rig!.built.registry.list()) Object.defineProperty(rig!.built.registry.adapter(a.id as never), "scopedSpawn", { value: true, configurable: true });
  setExitEvidence(rig!.db, new FakeExitEvidence()); configureExitProofs(rig!.db, { watchMs: 5 });
};
/** The plane stops, its file changes, and it comes back on the same database. The holder's place is free after that. */
const restart = async (change: (c: ResolvedConfig) => void, holder?: string, crashed = false) => {
  const old = rig!.built;
  old.scheduler.stop();
  // A crashed plane ends nothing on its way out.
  if (!crashed) await old.orchestrator.shutdown();
  await old.app.close(); // Stop the old credential sweep before closing the test database.
  change(rig!.config);
  const built = buildServer({ config: rig!.config, db: rig!.db });
  rig!.built = built;
  built.registry.init(); await built.registry.syncAll();
  proofs();
  built.scheduler.holdBoot();
  await built.orchestrator.reconcileOnBoot();
  await built.scheduler.reconcileOnBoot();
  if (holder) await built.scheduler.cancel(holder).catch(() => undefined);
  await built.scheduler.grantPass();
};

describe("an escalation that waits for a blocked Claude (review round 2, R2-1)", () => {
  const withCodex = (c: ResolvedConfig) => { (c.assistants as Record<string, unknown>)[CODEX] = fake("codex", ["gpt-6.2-sol"]); };
  const later = () => new Date(Date.now() + 3_600_000).toISOString();
  const handoff = (id: string, payload: object = {}) => rig!.built.app.inject({ method: "POST", url: `/api/tasks/${id}/handoff`, headers: rig!.auth(), payload });
  const wait = (id: string) => rig!.built.scheduler.condition(id);
  const page = async (id: string) => (await rig!.built.app.inject({ method: "GET", url: `/api/tasks/${id}`, headers: rig!.auth() })).json();
  /** Sonnet's work failed its checks, and Claude ran out of quota meanwhile. */
  const waiting = async (configure: (c: ResolvedConfig) => void = withCodex, checks: "fail-once" | "fail" = "fail-once", guarded = false) => {
    await boot(checks, configure, undefined, guarded);
    onStart = () => { onStart = undefined; rig!.built.cooldowns.penalize(ID, "limit", "out of quota", later()); };
    const id = (await rig!.built.app.inject({ method: "POST", url: "/api/tasks", headers: rig!.auth(), payload: { goal: CLEAR, repoPath: rig!.repo } })).json().taskId as string;
    await post(`/api/tasks/${id}/start`);
    await expect.poll(() => started.length === 1 && stateOf(id).state === "WAITING_RESOURCE" && decided(id).chosen === undefined, { timeout: 25_000 }).toBe(true);
    return id;
  };
  const ended = async (id: string) => { await expect.poll(() => stateOf(id).state, { timeout: 25_000 }).toMatch(/^(COMPLETED|WAITING_INPUT|FAILED)$/); await rig!.built.orchestrator.waitForSettled(id); };

  it.each([["the assistant they name", { to: CODEX }], ["whoever is free", {}]])("goes to %s at the person's word, once, and Claude's return starts nothing more", async (_who, payload) => {
    const id = await waiting();
    expect((await page(id)).handoffFromWait).toBe(true);
    // Run-now alone keeps it where it was.
    await rig!.built.scheduler.runNow(id);
    expect([stateOf(id).state, started.length]).toEqual(["WAITING_RESOURCE", 1]);

    const res = await handoff(id, payload);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ assistantId: CODEX });
    await ended(id);
    expect(stateOf(id).state).toBe("COMPLETED");
    expect(rig!.db.prepare("SELECT trigger, to_run_id FROM handoffs WHERE task_id = ? AND trigger = 'manual'").all(id)).toEqual([{ trigger: "manual", to_run_id: runsOf(id)[1]!.id }]);

    rig!.built.cooldowns.clear(ID);
    await rig!.built.scheduler.tick();
    await rig!.built.scheduler.grantPass();
    expect(started.map((s) => s.assistant)).toEqual([ID, CODEX]);
    expect(runsOf(id)).toHaveLength(2);
    expect(wait(id)?.state).toBe("consumed");
  });

  it.each([["two handoffs at once", false, [200, 409]], ["a run-now that came first", true, [409, 409]]] as const)("starts one successor for %s", async (_what, runNow, codes) => {
    const id = await waiting();
    rig!.built.cooldowns.clear(ID); // the automatic try could start now as well
    const { scheduler } = rig!.built;
    const answers = await Promise.all([...(runNow ? [scheduler.runNow(id)] : []), handoff(id, { to: CODEX }), handoff(id, { to: CODEX }), scheduler.tick()]);
    expect(answers.flatMap((a) => a && typeof a === "object" && "statusCode" in a ? [a.statusCode] : []).sort()).toEqual(codes);
    await ended(id);
    await scheduler.tick();
    expect(started.map((s) => s.assistant)).toEqual([ID, runNow ? ID : CODEX]);
  });

  it("does not follow the handed-over run with Opus when that fails its checks too", async () => {
    const id = await waiting(withCodex, "fail");
    expect((await handoff(id, { to: CODEX })).statusCode).toBe(200);
    await ended(id);
    rig!.built.cooldowns.clear(ID);
    await rig!.built.scheduler.tick();
    expect(stateOf(id)).toEqual({ state: "WAITING_INPUT", pause: "verification_failed" });
    expect(started.map((s) => s.assistant)).toEqual([ID, CODEX]);
  });

  it("refuses without touching the wait when nobody can take it, and the task still goes on to Opus", async () => {
    const id = await waiting();
    rig!.built.cooldowns.penalize(CODEX, "limit", "out of quota", later());
    const before = wait(id);
    for (const payload of [{ to: CODEX }, {}, { to: ID }, { to: "nobody" }]) expect((await handoff(id, payload)).statusCode).toBe(409);
    expect(wait(id)).toEqual(before);
    expect(stateOf(id).state).toBe("WAITING_RESOURCE");
    rig!.built.cooldowns.clear(ID);
    await rig!.built.scheduler.runNow(id);
    await ended(id);
    expect(started.map((s) => [s.assistant, s.model])).toEqual([[ID, "sonnet"], [ID, "opus"]]);
  });

  it("starts nothing for a cancelled task, and nothing after a cancel", async () => {
    const id = await waiting();
    await rig!.built.scheduler.cancel(id);
    expect((await handoff(id, { to: CODEX })).statusCode).toBe(409);
    await rig!.built.scheduler.tick();
    expect(stateOf(id).state).toBe("CANCELLED");
    expect(started).toHaveLength(1);
  });

  it("changes nothing while the workspace is closed, and goes ahead under a new request after it reopens", async () => {
    const id = await waiting(withCodex, "fail-once", true);
    const before = wait(id);
    move("close"); move("settle");
    expect((await handoff(id, { to: CODEX })).statusCode).toBeGreaterThanOrEqual(400);
    // Also when the close lands between the first look and the commit that replaces the wait.
    const blocked = vi.spyOn(rig!.built.scheduler, "blocked").mockReturnValue(false);
    await expect(rig!.built.orchestrator.handoff(id, CODEX as never)).rejects.toThrow();
    blocked.mockRestore();
    expect(wait(id)).toEqual(before);
    expect(rig!.db.prepare("SELECT 1 FROM handoffs WHERE task_id = ? AND trigger = 'manual'").all(id)).toEqual([]);
    move("reopen");
    expect((await handoff(id, { to: CODEX })).statusCode).toBe(200);
    await ended(id);
    expect(started.map((s) => s.assistant)).toEqual([ID, CODEX]);
  });

  it("still refuses every other scheduler wait", async () => {
    await boot("pass", withCodex);
    const id = task(CLEAR);
    rig!.built.scheduler.attach(id, { kind: "time", notBefore: later(), reason: "tonight" });
    const res = await handoff(id, { to: CODEX });
    expect([res.statusCode, res.json().error]).toEqual([409, "Scheduler owns task; use run-now"]);
    expect(await page(id)).not.toHaveProperty("handoffFromWait");
    expect(wait(id)).toMatchObject({ generation: 1, state: "active" });
  });

  it("waits for a person when the rule goes off before Claude is back", async () => {
    const id = await waiting();
    delete rig!.config.models.clearTaskRule;
    rig!.built.cooldowns.clear(ID);
    const later = wait(id)!;
    rig!.db.prepare("UPDATE wait_conditions SET not_before = '2020-01-01T00:00:00.000Z' WHERE task_id = ? AND generation = ?").run(id, later.generation);
    await rig!.built.scheduler.tick();
    await expect.poll(() => stateOf(id), { timeout: 25_000 }).toEqual({ state: "WAITING_INPUT", pause: "verification_failed" });
    expect(started).toHaveLength(1);
  });

  it("still goes on at a person's run-now after the rule went off, as an ordinary start", async () => {
    const id = await waiting();
    delete rig!.config.models.clearTaskRule;
    rig!.built.cooldowns.clear(ID);
    await rig!.built.scheduler.runNow(id);
    await ended(id);
    expect(started).toHaveLength(2);
    expect(runsOf(id)[1]!.source).not.toBe("task-clear");
  });
});

describe("a clear task that queued before a setting changed (review round 2, R2-2)", () => {
  const ACCOUNT = "account:acct";
  const claims = (id: string) => (rig!.db.prepare("SELECT COUNT(*) AS n FROM resource_claims WHERE task_id = ? AND resource = ? AND released_at IS NULL").get(id, ACCOUNT) as { n: number }).n;
  /** One place on the account, taken by a run that waits for an approval, and a clear task behind it that was routed to Sonnet. */
  const queued = async (body: object = {}, sizing?: "judge" | "words", model?: string, web: boolean | "confirm" = false) => {
    await boot("pass", (c) => {
      if (sizing) delete c.models.clearTaskRule;
      if (sizing === "judge") c.decisions.sites["task-classifier"].mode = "applied";
      c.policy.approvalMode = "prompt-on-escalation";
      c.accounts = { enforce: true, defaultLimit: null, maxInheritedKeys: 3, groups: { acct: { provider: "fake", limit: 1, members: [{ assistant: ID as never, runAs: "plane" }] } } };
    });
    proofs();
    const holder = task("Hold the account [FAKE:APPROVAL]");
    await post(`/api/tasks/${holder}/start`);
    await expect.poll(() => rig!.db.prepare("SELECT 1 FROM approvals WHERE state = 'pending'").get(), { timeout: 25_000 }).toBeTruthy();
    const question = "Explain in one short sentence why 2 + 3 = 5. Do not use tools, inspect files, or modify anything.";
    if (sizing === "judge") {
      const { createHash } = await import("node:crypto");
      const { TASK_JUDGE_MODEL, WIRE_QUESTIONS } = await import("../src/modules/jev-task-shadow.js");
      const hash = createHash("sha256").update(JSON.stringify([TASK_JUDGE_MODEL, WIRE_QUESTIONS, question])).digest("hex");
      rig!.db.prepare("INSERT INTO task_size_answers(question_sha256,sent_at,reserved_nano,outcome,level,high_stakes) VALUES(?,?,1,'answered','trivial',0)")
        .run(hash, new Date().toISOString());
    }
    const id = task(sizing === "judge" ? question : sizing === "words" ? SMALL_CLEAR : CLEAR, model ? { overrides: { model } } : {});
    if (web) {
      const preview = await post(`/api/tasks/${id}/compose`);
      expect(preview.compositionDigest).toBeTruthy();
      body = web === "confirm" ? { confirm: { assistantId: ID, compositionDigest: preview.compositionDigest } } : { ...body, compositionDigest: preview.compositionDigest };
    }
    const res = await rig!.built.app.inject({ method: "POST", url: `/api/tasks/${id}/start`, headers: rig!.auth(), payload: body });
    expect(res.statusCode, res.body).toBe(202);
    if (sizing) expect(decided(id).modelSelection).toMatchObject({ selector: "sonnet", source: "task-size" });
    else if (!model) expect(decided(id).taskClear.choice).toMatchObject({ step: "first", selector: "sonnet" });
    started = [];
    return { holder, id };
  };
  const done = async (id: string) => { await expect.poll(() => stateOf(id).state, { timeout: 25_000 }).toMatch(/^(COMPLETED|WAITING_INPUT|FAILED)$/); await rig!.built.orchestrator.waitForSettled(id); };

  it.each(["off", "shadow", "size-off"] as const)("redecides on the held assistant after a size rollback to %s", async mode => {
    const { holder, id } = await queued({}, mode === "size-off" ? "words" : "judge");
    await restart(c => {
      if (mode === "size-off") c.models.smallTaskRule = false;
      else c.decisions.sites["task-classifier"].mode = mode;
    }, holder);
    await done(id);
    expect(started.map(s => [s.assistant, s.model])).toEqual([[ID, "opus"]]);
    await expect.poll(() => claims(id)).toBe(0);
  });

  it("keeps a queued confirmation when only the quota reading changes", async () => {
    const { holder, id } = await queued({}, undefined, undefined, "confirm");
    rig!.db.prepare("INSERT INTO quota_snapshots(assistant_id,window,used_percent,source,observed_at) VALUES (?, '5h', 41, 'runtime-probe', ?)").run(ID, new Date().toISOString());
    await rig!.built.scheduler.cancel(holder);
    await rig!.built.scheduler.grantPass();
    await done(id);
    expect(stateOf(id).state).toBe("COMPLETED");
    expect(started).toEqual([expect.objectContaining({ assistant: ID, model: "sonnet" })]);
  });

  it.each(["composer error", "disabled assistant"])("holds a queued read-only start on %s and retries with its choices", async fault => {
    const { holder, id } = await queued({ overrides: { policy: { permission: "read-only" } } });
    const { built, db } = rig!;
    if (fault === "composer error") vi.spyOn(built.orchestrator.dispatchComposer!, "composeForDispatch").mockRejectedValueOnce(new Error("unavailable"));
    else built.registry.setOperatorState(ID, "disabled");
    await built.scheduler.cancel(holder);
    await built.scheduler.grantPass();
    await expect.poll(() => stateOf(id).state, { timeout: 25_000 }).toBe("WAITING_INPUT");
    expect(started).toEqual([]);
    expect((await built.app.inject({ method: "GET", url: `/api/tasks/${id}`, headers: rig!.auth() })).json().retryStart).toBe(true);
    built.registry.setOperatorState(ID, "none");
    let claimsAtEntry = 0;
    onStart = () => { claimsAtEntry = claims(id); };
    await post(`/api/tasks/${id}/start`);
    await done(id);
    expect(claimsAtEntry).toBe(1);
    expect(started).toHaveLength(1);
    expect(started[0]!.assistant).toBe(ID);
    expect(db.prepare("SELECT json_extract(policy, '$.approval.mode') FROM execution_requests WHERE task_id=?").pluck().all(id)).toEqual(["read-only"]);
  });

  it("replays a queued read-only override after restart", async () => {
    const { holder, id } = await queued({ overrides: { policy: { permission: "read-only" } } });
    await restart(() => {}, holder);
    await done(id);
    expect(started).toHaveLength(1);
    expect(rig!.db.prepare("SELECT json_extract(policy, '$.approval.mode') FROM execution_requests WHERE task_id=?").pluck().get(id)).toBe("read-only");
    await expect.poll(() => claims(id)).toBe(0);
  });

  it.each(["automatic", "web", "unmetered", "assistant", "model", "confirm"])("respects %s selection when a second account is available after restart", async (choice) => {
    const { holder, id } = await queued(choice === "assistant" ? { assistantId: ID } : {}, undefined, choice === "model" ? "sonnet" : undefined, choice === "confirm" ? "confirm" : choice === "web");
    const other = "other-claude";
    rig!.built.cooldowns.penalize(ID, "limit", "out of quota", new Date(Date.now() + 3_600_000).toISOString());
    await restart(c => {
      (c.assistants as Record<string, unknown>)[other] = fake("claude-code", ["opus", "sonnet"]);
      if (choice === "web") c.policy.approvalMode = "auto-approve"; // A restart cannot loosen the previewed policy.
      if (choice === "confirm") c.policy.approvalMode = "read-only"; // A changed explicit confirmation must still stop.
      if (choice !== "unmetered") c.accounts!.groups.second = { provider: "fake", limit: 1, members: [{ assistant: other as never, runAs: "plane" }] };
    }, holder);
    await rig!.built.scheduler.grantPass();
    expect(claims(id)).toBe(0);
    const pinned = choice === "assistant" || choice === "model" || choice === "confirm";
    if (pinned) {
      expect(stateOf(id).state).toBe("WAITING_RESOURCE");
      expect(started).toHaveLength(0);
      rig!.built.cooldowns.clear(ID);
      await rig!.built.scheduler.grantPass();
    }
    await done(id);
    if (choice === "confirm") {
      expect(stateOf(id)).toEqual({ state: "WAITING_INPUT", pause: "intervention_required" });
      expect(rig!.db.prepare("SELECT reason FROM dispatches WHERE task_id=?").pluck().get(id)).toBe("composition_changed");
      expect(started).toEqual([]);
      await expect.poll(() => claims(id)).toBe(0);
      return;
    }
    expect(started).toEqual([expect.objectContaining({ assistant: pinned ? ID : other, model: "sonnet" })]);
    expect(rig!.db.prepare("SELECT resource FROM resource_claims WHERE task_id=?").all(id))
      .toEqual(choice === "unmetered" ? [] : [{ resource: pinned ? ACCOUNT : "account:second" }]);
    expect(rig!.db.prepare("SELECT json_extract(policy, '$.approval.mode') FROM execution_requests WHERE task_id=?").pluck().get(id))
      .toBe("prompt-on-escalation");
  });

  it("keeps the account place without claiming it when no alternative is eligible", async () => {
    const { holder, id } = await queued({}, undefined, undefined, true);
    rig!.built.cooldowns.penalize(ID, "limit", "out of quota", new Date(Date.now() + 3_600_000).toISOString());
    await restart(() => {}, holder);
    await rig!.built.scheduler.grantPass();
    expect(stateOf(id).state).toBe("WAITING_RESOURCE");
    expect(claims(id)).toBe(0);
    expect(started).toHaveLength(0);
    rig!.built.cooldowns.clear(ID);
    await rig!.built.scheduler.grantPass();
    await done(id);
    expect(started).toHaveLength(1);
    await expect.poll(() => claims(id)).toBe(0);
  });

  it("keeps its choice when nothing changed", async () => {
    const { holder, id } = await queued();
    await restart(() => {}, holder);
    await done(id);
    expect(started.map((s) => [s.model, s.effort])).toEqual([["sonnet", "medium"]]);
  });

  it.each<[string, (c: ResolvedConfig) => void]>([
    ["the rule went off", (c) => { delete c.models.clearTaskRule; }],
    ["the effort setting went off", (c) => { delete c.models.selection.applyEffort; }],
  ])("starts once on the default model, in its own place, after %s", async (_what, change) => {
    const { holder, id } = await queued();
    const attempt = rig!.db.prepare("SELECT attempt_id FROM execution_attempts WHERE task_id = ?").all(id);
    await restart(change, holder);
    await done(id);
    expect(stateOf(id).state).toBe("COMPLETED");
    expect(started.map((s) => s.model)).toEqual(["opus"]);
    expect(runsOf(id)).toMatchObject([{ model: "opus" }]);
    expect(runsOf(id)[0]!.source).not.toBe("task-clear");
    // The same place in the queue and one claim, now released; the run names the decision that was made again.
    expect(rig!.db.prepare("SELECT attempt_id FROM execution_attempts WHERE task_id = ?").all(id)).toEqual(attempt);
    await expect.poll(() => claims(id), { timeout: 25_000 }).toBe(0);
    const last = rig!.db.prepare("SELECT MAX(id) AS id FROM routing_decisions WHERE task_id = ?").get(id) as { id: number };
    expect(rig!.db.prepare("SELECT routing_decision_id AS id FROM execution_attempts WHERE task_id = ?").get(id)).toEqual(last);
    expect(decided(id).taskClear?.choice).toBeUndefined();
    expect(clearTrial(rig!.db).missions).toEqual([]);
  });

  it("does not replay a request that was written for Sonnet before the plane stopped", async () => {
    await boot("pass");
    proofs();
    const id = task(CLEAR);
    const { scheduler } = rig!.built;
    scheduler.attach(id, { kind: "time", notBefore: new Date().toISOString(), reason: "now" });
    // The plane stops after the request is written, before the provider is entered.
    (scheduler as unknown as { d: { boundary: (phase: string) => Promise<void> } }).d.boundary = async (phase) => { if (phase === "materialized") throw new Error("stopped"); };
    await scheduler.tick().catch(() => undefined);
    const request = () => rig!.db.prepare("SELECT json_extract(request_json, '$.model.id') AS model, superseded FROM execution_requests WHERE task_id = ? ORDER BY rowid").all(id);
    await expect.poll(request, { timeout: 25_000 }).toEqual([{ model: "sonnet", superseded: 0 }]);
    await restart((c) => { delete c.models.clearTaskRule; });
    await expect.poll(() => stateOf(id).state, { timeout: 25_000 }).toBe("WAITING_RESOURCE");
    expect(request()).toEqual([{ model: "sonnet", superseded: 1 }]);
    expect(started).toEqual([]);
    await rig!.built.scheduler.runNow(id);
    await done(id);
    expect(started.map((s) => s.model)).toEqual(["opus"]);
  });

  it("starts nothing that a person confirmed as something else", async () => {
    const { holder, id } = await queued();
    rig!.db.prepare("UPDATE execution_attempts SET launch_plan_json = ? WHERE task_id = ?")
      .run(JSON.stringify({ confirm: { assistantId: ID, compositionDigest: `sha256:${"0".repeat(64)}` } }), id);
    await restart((c) => { delete c.models.clearTaskRule; }, holder);
    await expect.poll(() => stateOf(id), { timeout: 25_000 }).toEqual({ state: "WAITING_INPUT", pause: "intervention_required" });
    expect(started).toEqual([]);
    await expect.poll(() => claims(id), { timeout: 25_000 }).toBe(0);
  });
});

describe("a redirected next try under accounts and restarts (review round 3)", () => {
  type Phase = "start_attempted" | "materialized";
  const boundary = (at: (phase: Phase) => Promise<void> | void) => { (rig!.built.scheduler as unknown as { d: { boundary: unknown } }).d.boundary = at; };
  const accounts = () => ({ enforce: true, defaultLimit: null, maxInheritedKeys: 3, groups: {
    claude: { provider: "fake", limit: 1, members: [{ assistant: ID as never, runAs: "plane" as const }] },
    codex: { provider: "fake", limit: 1, members: [{ assistant: CODEX as never, runAs: "plane" as const }] } } });
  const setup = (enforce: boolean) => (c: ResolvedConfig) => {
    // These account handoffs need a relay-capable destination. The fake really waits for an approval.
    vi.spyOn(routing, "hasCodexRelay").mockImplementation(m => m?.providerDetail?.harness === "codex" && m.harness?.approvalRelay === true);
    (c.assistants as Record<string, unknown>)[CODEX] = fake("codex", ["gpt-6.2-sol"]);
    c.policy.approvalMode = "prompt-on-escalation";
    c.scheduler = { ...c.scheduler!, resources: { slot: 1 } };
    if (enforce) c.accounts = accounts();
  };
  const begin = (id: string, assistantId: string) => rig!.built.app.inject({ method: "POST", url: `/api/tasks/${id}/start`, headers: rig!.auth(), payload: { assistantId } });
  const handoff = (id: string, payload: object = { to: CODEX }) => rig!.built.app.inject({ method: "POST", url: `/api/tasks/${id}/handoff`, headers: rig!.auth(), payload });
  const wait = (id: string) => rig!.built.scheduler.condition(id);
  const claimsOf = (id: string) => (rig!.db.prepare("SELECT c.resource, a.assistant_id AS assistant, c.released_at IS NULL AS live FROM resource_claims c JOIN execution_attempts a ON a.attempt_id = c.attempt_id WHERE c.task_id = ? ORDER BY c.claim_id").all(id) as Array<{ resource: string; assistant: string; live: number }>);
  const pending = (id: string) => rig!.db.prepare("SELECT a.provider_request_id AS id FROM approvals a JOIN runs r ON r.id = a.session_id WHERE r.task_id = ? AND a.state = 'pending'").get(id) as { id: string } | undefined;
  const holds = async (id: string) => { await expect.poll(() => pending(id), { timeout: 25_000 }).toBeTruthy(); };
  const ended = async (id: string) => { await expect.poll(() => stateOf(id).state, { timeout: 25_000 }).toMatch(/^(COMPLETED|WAITING_INPUT|FAILED)$/); await rig!.built.orchestrator.waitForSettled(id); };
  const mine = (holders: string[]) => started.filter((s) => !holders.some((h) => s.prompt.includes(h))).map((s) => s.assistant);
  const HOLD = "Hold the account [FAKE:APPROVAL]";
  /** Sonnet's checks failed while another task was next on Claude's account, so Opus queues behind it. */
  const queuedOpus = async (slot = false) => {
    await boot("fail-once", setup(true)); proofs();
    const id = task(CLEAR);
    if (slot) { rig!.built.scheduler.attach(id, { kind: "resource", resource: "slot", units: 1, reason: "needs the slot" }); void rig!.built.scheduler.runNow(id); await expect.poll(() => started.length, { timeout: 25_000 }).toBe(1); }
    else expect((await begin(id, ID)).statusCode).toBe(200);
    const holder = task(HOLD);
    // Sonnet's place may be free already while its checks still run.
    expect([200, 202]).toContain((await begin(holder, ID)).statusCode);
    await holds(holder);
    await expect.poll(() => [stateOf(id).state, rig!.db.prepare("SELECT state, account_key FROM execution_attempts WHERE task_id = ? ORDER BY rowid DESC LIMIT 1").get(id)], { timeout: 25_000 })
      .toEqual(["WAITING_RESOURCE", { state: "queued", account_key: "account:claude" }]);
    return { id, holder };
  };

  it.each([["only Claude's account", false], ["a pool of its own as well", true]])("starts Codex once on its own account while Claude's stays taken, for a task that owes %s", async (_what, slot) => {
    const { id, holder } = await queuedOpus(slot);
    const res = await handoff(id);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ assistantId: CODEX });
    await ended(id);
    expect(stateOf(id).state).toBe("COMPLETED");
    expect(pending(holder)).toBeTruthy();
    // Codex held its own account, and the task's own pool where it owes one; never Claude's.
    expect(claimsOf(id).filter((c) => c.assistant === CODEX).map((c) => c.resource).sort()).toEqual(["account:codex", ...(slot ? ["slot"] : [])]);
    await expect.poll(() => claimsOf(id).filter((c) => c.live), { timeout: 25_000 }).toEqual([]);
    await rig!.built.scheduler.cancel(holder);
    await rig!.built.scheduler.tick(); await rig!.built.scheduler.grantPass();
    expect(mine([HOLD])).toEqual([ID, CODEX]);
    expect(rig!.db.prepare("SELECT state FROM execution_attempts WHERE task_id = ? AND state IN ('queued', 'held')").all(id)).toEqual([]);
  });

  it("waits for Codex's account when that is taken too, and starts once when it is free", async () => {
    const { id } = await queuedOpus();
    const other = task(`${HOLD} of Codex`);
    expect((await begin(other, CODEX)).statusCode).toBe(200);
    await holds(other);
    expect((await handoff(id)).json()).toEqual({ deferred: "resource", resource: "account:codex", units: 1 });
    expect(wait(id)).toMatchObject({ resource: "account:codex", continuation: { trigger: "manual", to: CODEX, from: ID } });
    await rig!.built.scheduler.cancel(other);
    await ended(id);
    expect(stateOf(id).state).toBe("COMPLETED");
    expect(mine([HOLD])).toEqual([ID, CODEX]);
  });

  it("does the same for an ordinary handoff of a task that once queued for Claude's account", async () => {
    await boot("fail", (c) => { setup(true)(c); delete c.models.clearTaskRule; }); proofs();
    const holder = task(HOLD);
    await begin(holder, ID); await holds(holder);
    const id = task(CLEAR);
    expect((await begin(id, ID)).statusCode).toBe(202);
    await rig!.built.scheduler.cancel(holder);
    await ended(id);
    const next = task(HOLD);
    await expect.poll(async () => (await begin(next, ID)).statusCode, { timeout: 25_000 }).toBe(200);
    const res = await handoff(id);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ assistantId: CODEX });
    await ended(id);
    expect(mine([HOLD])).toEqual([ID, CODEX]);
  });

  it("hands over a task that once queued for an account after account enforcement went off", async () => {
    await boot("fail", (c) => { setup(true)(c); delete c.models.clearTaskRule; }); proofs();
    const holder = task(HOLD);
    await begin(holder, ID); await holds(holder);
    const id = task(CLEAR);
    expect((await begin(id, ID)).statusCode).toBe(202);
    await rig!.built.scheduler.cancel(holder);
    await ended(id);
    expect(stateOf(id).state).toBe("WAITING_INPUT");
    expect(rig!.built.scheduler.requirement(id)).toEqual({ resource: "account:claude", units: 1 });
    await restart((c) => { delete c.accounts; });
    const res = await handoff(id);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ assistantId: CODEX });
    await ended(id);
    expect(mine([HOLD])).toEqual([ID, CODEX]);
  });

  /** Opus waits for a blocked Claude. */
  const blocked = async (enforce: boolean) => {
    await boot("fail-once", setup(enforce)); proofs();
    onStart = () => { onStart = undefined; rig!.built.cooldowns.penalize(ID, "limit", "out of quota", new Date(Date.now() + 3_600_000).toISOString()); };
    const id = task(CLEAR);
    expect((await begin(id, ID)).statusCode).toBe(200);
    await expect.poll(() => started.length === 1 && stateOf(id).state === "WAITING_RESOURCE" && decided(id).chosen === undefined, { timeout: 25_000 }).toBe(true);
    return id;
  };

  it.each([["off", false], ["on", true]])("still goes to Codex, once, when the plane stops at start_attempted with account enforcement %s", async (_what, enforce) => {
    const id = await blocked(enforce);
    let reached = false;
    boundary((phase) => { if (phase !== "start_attempted") return; reached = true; return new Promise<void>(() => {}); });
    void handoff(id).catch(() => undefined);
    await expect.poll(() => reached, { timeout: 25_000 }).toBe(true);
    const cut = rig!.built.scheduler.dispatches(id).find((d) => d.phase === "start_attempted")!;
    const asked = wait(id)!;
    expect(asked.continuation).toMatchObject({ trigger: "manual", to: CODEX, from: ID });
    expect(runsOf(id)).toHaveLength(1);
    rig!.built.cooldowns.clear(ID); // Claude is free again, so only the person's word sends the task to Codex

    await restart(() => {}, undefined, true);
    await ended(id);
    expect(stateOf(id).state).toBe("COMPLETED");
    expect(rig!.db.prepare("SELECT continuation, checkpoint_id FROM wait_conditions WHERE task_id = ? AND generation > ?").all(id, asked.generation))
      .toEqual([{ continuation: JSON.stringify(asked.continuation), checkpoint_id: asked.checkpointId }]);
    expect(rig!.db.prepare("SELECT superseded FROM execution_requests WHERE id = ?").get(cut.dispatch_id)).toEqual({ superseded: 1 });
    expect(rig!.db.prepare("SELECT to_run_id FROM handoffs WHERE task_id = ? AND trigger = 'manual'").all(id)).toEqual([{ to_run_id: runsOf(id)[1]!.id }]);
    await rig!.built.scheduler.tick(); await rig!.built.scheduler.grantPass();
    expect(started.map((s) => s.assistant)).toEqual([ID, CODEX]);
    await expect.poll(() => claimsOf(id).filter((c) => c.live), { timeout: 25_000 }).toEqual([]);
  });

  it("still goes to Codex, once, when its start is refused at the commit because its account changed", async () => {
    const id = await blocked(true);
    let changed = false;
    boundary((phase) => {
      if (phase !== "start_attempted" || changed) return;
      changed = true;
      const { codex, ...others } = rig!.config.accounts!.groups;
      rig!.config.accounts!.groups = { ...others, codexNew: codex! };
      rig!.built.cooldowns.clear(ID);
    });
    await handoff(id);
    await expect.poll(async () => { await rig!.built.scheduler.tick(); return stateOf(id).state; }, { timeout: 25_000 }).toBe("COMPLETED");
    await rig!.built.orchestrator.waitForSettled(id);
    expect(changed).toBe(true);
    // Each run a handoff led to is on record, the refused one too, and none is left waiting for a run.
    expect(rig!.db.prepare("SELECT to_run_id FROM handoffs WHERE task_id = ? AND trigger = 'manual' ORDER BY rowid").all(id)).toEqual(runsOf(id).slice(1).map((r) => ({ to_run_id: r.id })));
    expect(started.map((s) => s.assistant)).toEqual([ID, CODEX]);
  });
});
