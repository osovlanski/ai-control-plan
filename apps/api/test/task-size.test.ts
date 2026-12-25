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

describe("small, low-risk tasks run on the lighter model", () => {
  it.each([true, false])("requests Sonnet for a small task and the default for the rest (composer %s)", async (enabled) => {
    await boot({ enabled });
    const small = task(SMALL);
    const route = await call("POST", `/api/tasks/${small}/route`, {});
    expect(route.body.explanation ?? route.body).toMatchObject({
      modelSelection: { selector: "sonnet", source: "task-size" },
      taskSize: { version: "task-size-v1", small: true, rule: "mechanical-edit", selector: "sonnet" },
    });
    if (enabled) {
      const composed = await call("POST", `/api/tasks/${small}/compose`, {});
      expect(composed.body.specDraft.model.primary.id).toBe("sonnet");
      expect(composed.body.modelSelection).toMatchObject({ selector: "sonnet", source: "task-size" });
      expect(JSON.stringify(composed.body.decision)).toContain("model sonnet from the small-task rule");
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
    db.prepare("UPDATE verification_runs SET evaluation = json_set(evaluation, '$.passed', json('false')) WHERE id = ?").run(session!.id);
    expect((await call("GET", `/api/tasks/${id}/estimate`)).body.routing.modelSelection).toMatchObject({ selector: "opus", source: "default" });
  });

  it("forecasts per part what the part then runs on", async () => {
    await boot();
    const id = task("Implement the quota helper, add regression tests, write a short release note");
    const plan = (await call("GET", `/api/tasks/${id}/plan`)).body;
    expect(plan.parts.map((p: { expected: unknown }) => p.expected)).toEqual([
      { assistantId: ID, model: "opus" }, { assistantId: ID, model: "opus" }, { assistantId: ID, model: "sonnet", because: "task-size" },
    ]);
    expect((await call("POST", `/api/tasks/${id}/plan`, { planDigest: plan.planDigest })).status).toBeLessThan(300);
    const parts = (await call("GET", `/api/tasks/${id}/plan`)).body.subtaskIds as string[];
    const models = await Promise.all(parts.map(async (p) => (await call("POST", `/api/tasks/${p}/compose`, {})).body.specDraft.model.primary.id));
    expect(models).toEqual(["opus", "opus", "sonnet"]);
  });
});
