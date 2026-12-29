/** The small-task rule through the real API: preview, revision, launch and plan name the same model (API 2.62). */
import { afterEach, describe, expect, it } from "vitest";
import type { ResolvedConfig } from "../src/config.js";
import { bootRig, type Rig, type RigOptions } from "./helpers/composer-cockpit.js";

const ID = "personal-claude";
const claude = (models = ["opus", "sonnet", "haiku"], harness = "claude-code") =>
  ({ [ID]: { provider: "fake", options: { harness, models: models.map((id) => ({ id })) } } }) as unknown as ResolvedConfig["assistants"];
const SMALL = "Fix the typo in the header";
const LARGE = "Refactor the parser module";

let rig: Rig | undefined;
afterEach(async () => { await rig?.built.orchestrator.shutdown(); await rig?.close(); rig = undefined; });
const boot = async (options: RigOptions = {}) => { rig = await bootRig({ enabled: true, assistants: claude(), ...options }); };
const call = async (method: "GET" | "POST", url: string, payload?: object) => {
  const res = await rig!.built.app.inject({ method, url, headers: rig!.auth(), ...(payload ? { payload } : {}) });
  return { status: res.statusCode, body: res.json() };
};
const task = (goal: string, more: object = {}) => rig!.built.tasks.create({ goal, repoPath: rig!.repo, ...more }).taskId;
const run = async (id: string) => {
  const res = await call("POST", `/api/tasks/${id}/start`, {});
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  await rig!.built.orchestrator.waitForSettled(id);
  return rig!.db.prepare("SELECT model_requested AS model, model_requested_source AS source FROM runs WHERE task_id = ? ORDER BY started_at DESC LIMIT 1").get(id);
};
const check = (status: "passed" | "failed" | "blocked" | "skipped", required = true) =>
  ({ name: `check ${status}`, kind: "tests", required, status, passed: status === "passed", summary: "" });
/** The plane's checks of this task's runs, as a refusal with these results. */
const refused = (id: string, checks: object[]) =>
  expect(rig!.db.prepare("UPDATE verification_runs SET evaluation = ? WHERE session_id IN (SELECT id FROM runs WHERE task_id = ?)")
    .run(JSON.stringify({ passed: false, checks }), id).changes).toBe(1);

describe("small, low-risk tasks run on the lighter model", () => {
  it.each([true, false])("requests Sonnet for a small task and the default for the rest (composer %s)", async (enabled) => {
    await boot({ enabled });
    const small = task(SMALL);
    const route = await call("POST", `/api/tasks/${small}/route`, {});
    expect(route.body.explanation ?? route.body).toMatchObject({
      modelSelection: { selector: "sonnet", source: "task-size" },
      taskSize: { version: "task-size-v4", small: true, rule: "mechanical-edit", selector: "sonnet" },
    });
    if (enabled) {
      const composed = await call("POST", `/api/tasks/${small}/compose`, {});
      expect(composed.body.specDraft.model.primary.id).toBe("sonnet");
      expect(composed.body.modelSelection).toMatchObject({ selector: "sonnet", source: "task-size" });
      expect(JSON.stringify(composed.body.decision)).toContain("model sonnet from the task-size rule");
    }
    expect((await call("GET", `/api/tasks/${small}/estimate`)).body).toMatchObject({
      routing: { modelSelection: { source: "task-size" } }, estimate: { subject: { model: "sonnet", modelSource: "routing (small, low-risk task)" } },
    });
    expect(await run(small)).toEqual({ model: "sonnet", source: "task-size" });
    // Without a composer nothing names a model for the rest, as before: the CLI's own default runs.
    expect(await run(task(LARGE))).toEqual(enabled ? { model: "opus", source: "revision" } : { model: null, source: null });
  });

  it("never outranks a pinned model, and a fresh pin is not explained by size", async () => {
    await boot();
    expect(await run(task(SMALL, { overrides: { model: "haiku" } }))).toEqual({ model: "haiku", source: "task-override" });
    const pinned = await call("POST", `/api/tasks/${task(SMALL, { overrides: { model: "opus" } })}/route`, {});
    expect(JSON.stringify(pinned.body)).not.toContain("task-size");
  });

  it.each([
    ["the operator turned it off", { configure: (c: ResolvedConfig) => { c.models.smallTaskRule = false; } }],
    ["the assistant does not offer Sonnet", { assistants: claude(["opus"]) }],
    ["the harness has no small-task model", { assistants: claude(["opus", "sonnet"], "codex") }],
  ] as Array<[string, RigOptions]>)("changes nothing when %s", async (_why, options) => {
    await boot(options);
    const res = await call("POST", `/api/tasks/${task(SMALL)}/route`, {});
    expect(JSON.stringify(res.body)).not.toMatch(/task-size|taskSize/);
    expect(JSON.stringify(res.body)).toContain('"selector":"opus"');
  });

  it("goes back to the default when the plane's checks refused the small model's work", async () => {
    await boot({ configure: (c) => { c.execution.harnessModes.single = true; } });
    const id = task(SMALL);
    await run(id);
    const { db } = rig!;
    const session = db.prepare("SELECT v.id FROM verification_runs v JOIN runs r ON r.id = v.session_id WHERE r.task_id = ?").get(id) as { id: string } | undefined;
    expect(session).toBeDefined();
    const before = await call("GET", `/api/tasks/${id}/estimate`);
    expect(before.body.routing.modelSelection.selector).toBe("sonnet");
    refused(id, [check("failed")]);
    expect((await call("GET", `/api/tasks/${id}/estimate`)).body.routing.modelSelection).toMatchObject({ selector: "opus", source: "default" });
  });

  it("forecasts per part what the part then runs on", async () => {
    await boot();
    const id = task("Implement the quota helper, add regression tests, write a short release note");
    const plan = (await call("GET", `/api/tasks/${id}/plan`)).body;
    expect(plan.parts.map((p: { expected: unknown }) => p.expected)).toEqual([
      { assistantId: ID, model: "opus" }, { assistantId: ID, model: "opus" }, { assistantId: ID, model: "sonnet", because: "task-size", size: "small" },
    ]);
    expect((await call("POST", `/api/tasks/${id}/plan`, { planDigest: plan.planDigest })).status).toBeLessThan(300);
    const parts = (await call("GET", `/api/tasks/${id}/plan`)).body.subtaskIds as string[];
    const models = await Promise.all(parts.map(async (p) => (await call("POST", `/api/tasks/${p}/compose`, {})).body.specDraft.model.primary.id));
    expect(models).toEqual(["opus", "opus", "sonnet"]);
  });

  const effortOf = (id: string) => {
    const row = rig!.db.prepare("SELECT explanation FROM routing_decisions WHERE task_id = ? ORDER BY id DESC LIMIT 1").get(id) as { explanation: string };
    const { modelRecommendation, taskSize } = JSON.parse(row.explanation);
    return { effort: modelRecommendation.effortPlan.choices.find((c: { assistantId: string }) => c.assistantId === ID).effort, size: taskSize?.size, selector: taskSize?.selector };
  };
  const routed = async (goal: string, more: object = {}) => { const id = task(goal, more); await call("POST", `/api/tasks/${id}/route`, {}); return effortOf(id); };

  it("plans the effort by size, and an operator's row changes one assistant's", async () => {
    await boot();
    expect(await routed(SMALL)).toEqual({ effort: "medium", size: "small", selector: "sonnet" });
    expect(await routed(LARGE)).toEqual({ effort: "medium", size: "normal", selector: undefined });
    expect(await routed("Investigate why the page loads slowly")).toEqual({ effort: "high", size: "hard", selector: undefined });
    await rig!.built.orchestrator.shutdown(); await rig!.close();
    await boot({ configure: (c) => { c.models.taskSizes = { [ID]: { small: { model: "haiku", effort: "low" }, normal: { effort: "high" }, hard: { model: "sonnet" } } }; } });
    expect(await routed(SMALL)).toEqual({ effort: "low", size: "small", selector: "haiku" });
    expect(await routed(LARGE)).toEqual({ effort: "high", size: "normal", selector: undefined });
    expect(await routed("Investigate why the page loads slowly")).toEqual({ effort: "high", size: "hard", selector: "sonnet" });
    // A profile says the effort directly, so the table does not move it.
    expect((await routed(LARGE, { profile: "fastest" })).effort).toBe("low");
  });

  it("starts the next try one size up after the plane's checks refused the work", async () => {
    await boot({ configure: (c) => { c.execution.harnessModes.single = true; } });
    const id = task(LARGE);
    await run(id);
    await call("POST", `/api/tasks/${id}/route`, {});
    expect(effortOf(id)).toMatchObject({ effort: "medium", size: "normal" });
    refused(id, [check("failed")]);
    await call("POST", `/api/tasks/${id}/route`, {});
    expect(effortOf(id)).toMatchObject({ effort: "high", size: "hard" });
  });

  it.each([
    ["a blocked check", [check("blocked")], "small", "checks-could-not-run"],
    ["a skipped required check", [check("passed"), check("skipped")], "small", "checks-could-not-run"],
    ["a failed check that was not required", [check("blocked"), check("failed", false)], "small", "checks-could-not-run"],
    ["one failed and one blocked check", [check("blocked"), check("failed")], "normal", undefined],
    ["a failed check from before statuses", [{ name: "tests", kind: "tests", required: true, passed: false, summary: "" }], "normal", undefined],
  ])("after %s, moves the size only when a check ran and failed", async (_what, checks, size, notCounted) => {
    await boot({ configure: (c) => { c.execution.harnessModes.single = true; } });
    const id = task(SMALL);
    await run(id);
    refused(id, checks);
    const { explanation, ...rest } = (await call("POST", `/api/tasks/${id}/route`, {})).body;
    const { taskSize } = explanation ?? rest;
    expect(taskSize.size).toBe(size);
    expect(taskSize.notCounted).toBe(notCounted);
    expect(taskSize.rule).toBe(size === "small" ? "mechanical-edit" : "checks-failed");
    const row = rig!.db.prepare("SELECT explanation FROM routing_decisions WHERE task_id = ? ORDER BY id DESC LIMIT 1").get(id) as { explanation: string };
    expect(JSON.parse(row.explanation).taskSize).toEqual(taskSize);
  });

  it("runs high-risk work like any other, at the default model and level", async () => {
    await boot();
    expect(await routed("Drop the staging analytics table")).toEqual({ effort: "medium", size: "normal", selector: undefined });
    expect(await routed("Debug the race in the scheduler")).toEqual({ effort: "high", size: "hard", selector: undefined });
  });

  it("shows on a plan's part the effort the part then starts at", async () => {
    await boot({ configure: (c) => { c.models.taskSizes = { [ID]: { normal: { effort: "low" } } }; } });
    const id = task("Implement the quota helper, add regression tests, write a short release note");
    const plan = (await call("GET", `/api/tasks/${id}/plan`)).body;
    const shown = plan.parts.map((p: { effort: string; expected: { effort?: string } }) => p.expected.effort ?? p.effort);
    expect(shown).toEqual(["high", "low", "low"]);
    await call("POST", `/api/tasks/${id}/plan`, { planDigest: plan.planDigest });
    const parts = (await call("GET", `/api/tasks/${id}/plan`)).body.subtaskIds as string[];
    for (const p of parts) await call("POST", `/api/tasks/${p}/route`, {});
    expect(parts.map((p) => effortOf(p).effort)).toEqual(shown);
  });

  const CODEX = ["default", "gpt-6-luna", "gpt-6.2-sol", "gpt-6.3-astra"];
  const codex = (options: object = { modelEffort: true }, models = CODEX) =>
    ({ [ID]: { provider: "fake", options: { harness: "codex", models: models.map((id) => ({ id })), ...options } } }) as unknown as ResolvedConfig["assistants"];
  const launched = (id: string) => rig!.db.prepare("SELECT model_requested AS model, effort_reported AS effort, effort_reported_source AS source FROM runs WHERE task_id = ? ORDER BY started_at DESC LIMIT 1").get(id);
  const on = (c: ResolvedConfig) => { c.execution.harnessModes.single = true; c.models.selection.applyEffort = true; };

  it("starts Codex on the model of the size, at the level of that model", async () => {
    await boot({ assistants: codex(), configure: on });
    for (const [goal, model, effort] of [[SMALL, "gpt-6-luna", "high"], [LARGE, "gpt-6.2-sol", "medium"], ["Investigate why the page loads slowly", "gpt-6.2-sol", "high"]] as const) {
      const id = task(goal);
      await run(id);
      expect(launched(id), goal).toEqual({ model, effort, source: "applied" });
    }
    // A model that a person chose runs at its own level: the table's belongs to another model.
    const pinned = task(SMALL, { overrides: { model: "gpt-6.3-astra" } });
    await run(pinned);
    expect(launched(pinned)).toEqual({ model: "gpt-6.3-astra", effort: null, source: null });
  });

  it.each([
    ["the assistant lists only its default", codex(undefined, ["default"]), "default"],
    ["its transport takes no level", codex({}), "gpt-6-luna"],
  ])("hands Codex no level when %s", async (_why, assistants, model) => {
    await boot({ assistants, configure: on });
    const id = task(SMALL);
    await run(id);
    expect(launched(id)).toEqual({ model, effort: null, source: null });
  });

  it("shows on a Codex plan's part the model and level the part then starts at", async () => {
    await boot({ assistants: codex(), configure: on });
    const id = task("Implement the quota helper, add regression tests, write a short release note");
    const plan = (await call("GET", `/api/tasks/${id}/plan`)).body;
    const shown = plan.parts.map((p: { effort: string; expected: { model: string; effort?: string } }) => [p.expected.model, p.expected.effort ?? p.effort]);
    expect(shown).toEqual([["gpt-6.2-sol", "high"], ["gpt-6.2-sol", "medium"], ["gpt-6-luna", "low"]]);
    await call("POST", `/api/tasks/${id}/plan`, { planDigest: plan.planDigest });
    const parts = (await call("GET", `/api/tasks/${id}/plan`)).body.subtaskIds as string[];
    const routes = [];
    for (const p of parts) routes.push((await call("POST", `/api/tasks/${p}/route`, {})).body);
    expect(routes.map((r) => { const { selector, effort } = (r.explanation ?? r).taskSize; return [selector, effort]; })).toEqual(shown);
  });
});
