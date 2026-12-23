/**
 * Model split slice 5b (API 2.47): the plan of one task, and its approval. Approving creates every
 * part as a subtask with the model the person saw, or nothing at all, and starts none of them.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { AA_NORMALIZATION_VERSION, type AssistantId } from "@agent-plane/core";
import type { CatalogObservation, CatalogSource } from "../src/modules/model-catalog.js";
import { createParts, planFor, type PlanParent, type TaskPlan } from "../src/modules/operator-plan.js";
import { operatorPreview } from "../src/modules/operator-preview.js";
import type { SubtaskService } from "../src/modules/subtasks.js";
import { bootRig, type Rig, type RigOptions } from "./helpers/composer-cockpit.js";

const GOAL = "Implement the quota helper, add regression tests, review the diff";
const A = "fake-a" as AssistantId;
let rig: Rig | undefined;
afterEach(async () => { await rig?.built.orchestrator.shutdown(); await rig?.close(); rig = undefined; vi.restoreAllMocks(); });

/** One fake model with a general score, so every part of GOAL ranks it. */
const evidence: CatalogSource = {
  name: "test-benchmark",
  collect: async () => {
    const provenance = { source: "external:artificial-analysis" as const, tier: "external-benchmark" as const, observedAt: new Date(Date.now() - 86_400_000).toISOString(),
      benchmark: { release: "intelligence-index-4.3", category: "general" }, normalizationVersion: AA_NORMALIZATION_VERSION, attribution: "test" };
    return { observations: [{ modelId: "fake-1", provider: "fake", provenance, benchmarks: [{ dimension: "general" as const, normalized: 0.8, raw: { metric: "artificial_analysis_intelligence_index", value: 80, unit: "index-0-100" },
      sourceModelId: "fake-1", normalizationVersion: AA_NORMALIZATION_VERSION, provenance, freshness: "fresh" as const }] } satisfies CatalogObservation] };
  },
};
async function boot(options: RigOptions = {}) {
  rig = await bootRig({ assistants: { [A]: { provider: "fake" } }, enabled: false, ...options,
    configure: (c) => { c.models.selection.baseConfigAttestedAt = new Date(Date.now() - 86_400_000).toISOString(); options.configure?.(c); },
    serverDeps: { modelCatalogSources: [evidence] } });
  await rig.built.modelCatalog.refresh();
  return rig;
}
const call = async (method: "GET" | "POST", url: string, payload?: unknown, headers = rig!.auth()) => {
  const r = await rig!.built.app.inject({ method, url, headers, ...(payload !== undefined ? { payload: payload as object } : {}) });
  return { status: r.statusCode, body: r.json() as Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
};
const parent = (goal = GOAL, extra: object = {}) => rig!.built.tasks.create({ goal, repoPath: rig!.repo, ...extra }).taskId;
const plan = async (id: string) => (await call("GET", `/api/tasks/${id}/plan`)).body as unknown as TaskPlan;
const approve = (id: string, planDigest: string) => call("POST", `/api/tasks/${id}/plan`, { planDigest });
const count = (t: string) => (rig!.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;

describe("GET /api/tasks/:id/plan", () => {
  it("shows the parts with their models, writes nothing, and answers the same digest twice", async () => {
    await boot();
    const id = parent();
    const before = [count("tasks"), count("runs"), count("routing_decisions"), count("wait_conditions")];
    const p = await plan(id);
    expect(p.blockedBy).toBeNull();
    expect(p.parts.map((x) => [x.id, x.profile, x.modelStatus, x.proposal?.model])).toEqual([
      ["code", "best-quality", "ranked", "fake-1"], ["tests", "auto", "ranked", "fake-1"], ["review", "auto", "ranked", "fake-1"]]);
    expect((await plan(id)).planDigest).toBe(p.planDigest);
    expect([count("tasks"), count("runs"), count("routing_decisions"), count("wait_conditions")]).toEqual(before);
    expect((await call("GET", "/api/tasks/nope/plan")).status).toBe(404);
  });

  it("says why a plan cannot be applied", async () => {
    await boot();
    expect((await plan(parent("Fix the login bug"))).blockedBy).toBe("not_splittable");
    expect((await plan(parent(`Implement ${"x".repeat(5000)}, add tests`))).blockedBy).toBe("not_splittable");
    const started = parent();
    rig!.built.tasks.transition(started, "ROUTING");
    expect((await plan(started)).blockedBy).toBe("parent_started");
    expect((await plan(rig!.built.tasks.create({ goal: GOAL, parentTaskId: parent() }).taskId)).blockedBy).toBe("parent_is_subtask");
  });
});

describe("POST /api/tasks/:id/plan", () => {
  it("creates the approved parts as a chain, pinned to the approved model, and starts nothing", async () => {
    await boot();
    const id = parent(GOAL, { constraints: ["no new deps"] });
    const { planDigest } = await plan(id);
    const start = vi.spyOn(rig!.built.registry.adapter(A), "start");
    const res = await approve(id, planDigest);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const [code, tests, review] = res.body.parts;
    expect(res.body.parts.map((p: Record<string, unknown>) => [p.phase, p.dependsOn, p.assistantId, p.model])).toEqual([
      ["code", [], A, "fake-1"], ["tests", [code.taskId], A, "fake-1"], ["review", [tests.taskId], A, "fake-1"]]);
    const row = (t: string) => rig!.built.tasks.get(t)!;
    expect([code, tests, review].map((p) => row(p.taskId).state)).toEqual(["CREATED", "WAITING_RESOURCE", "WAITING_RESOURCE"]);
    expect(row(tests.taskId)).toMatchObject({ parent_task_id: id, repo_path: rig!.repo, goal: "add regression tests" });
    expect(JSON.parse(row(code.taskId).intent_json)).toMatchObject({ profile: "best-quality", overrides: { assistantId: A, model: "fake-1" } });
    const rules = rig!.built.tasks.envelope(review.taskId).constraints;
    expect(rules).toEqual(expect.arrayContaining(["no new deps", "Do not edit any files.", expect.stringContaining(`part 3 of 3 of a larger request: "${GOAL}"`)]));
    expect(row(id).state).toBe("CREATED");
    expect(start).not.toHaveBeenCalled();
    expect(count("runs")).toBe(0);
  });

  it("runs the whole chain, each part under its approved model, once the first part is started", async () => {
    await boot();
    const id = parent();
    const { parts } = (await approve(id, (await plan(id)).planDigest)).body as { parts: Array<{ taskId: string }> };
    expect((await call("POST", `/api/tasks/${parts[0]!.taskId}/start`, {})).status).toBe(200);
    await vi.waitFor(() => expect(rig!.built.tasks.get(parts[2]!.taskId)!.state).toBe("COMPLETED"), { timeout: 15_000, interval: 25 });
    const models = rig!.db.prepare("SELECT model_requested AS m, model_requested_source AS s FROM runs").all();
    expect(models).toEqual(Array(3).fill({ m: "fake-1", s: "task-override" }));
  }, 30_000);

  it("a second approval creates nothing and names the parts that exist", async () => {
    await boot();
    const id = parent();
    const { planDigest } = await plan(id);
    const first = await approve(id, planDigest);
    const again = await approve(id, planDigest);
    expect(again).toMatchObject({ status: 409, body: { reason: "already_split" } });
    expect(again.body.plan.subtaskIds).toEqual(first.body.parts.map((p: { taskId: string }) => p.taskId));
    expect(count("tasks")).toBe(4);
  });

  it("refuses a plan that changed since it was read, and answers the new one", async () => {
    await boot();
    const id = parent();
    const { planDigest } = await plan(id);
    rig!.db.prepare("UPDATE assistants SET operator_state = 'disabled' WHERE id = ?").run(A);
    const res = await approve(id, planDigest);
    expect(res).toMatchObject({ status: 409, body: { reason: "plan_changed" } });
    expect(res.body.plan.planDigest).not.toBe(planDigest);
    expect(count("tasks")).toBe(1);
  });

  it("creates none of the parts when one cannot be created", async () => {
    await boot({ configure: (c) => { c.subtasks = { maxChildren: 2 }; } });
    const id = parent();
    const res = await approve(id, (await plan(id)).planDigest);
    expect(res).toMatchObject({ status: 409, body: { reason: "subtask_limit" } });
    expect(count("tasks")).toBe(1);
    expect(count("wait_conditions")).toBe(0);
  });

  it("accepts only a digest, only from commands.write", async () => {
    await boot();
    const id = parent();
    const { planDigest } = await plan(id);
    for (const body of [{}, { planDigest: "x" }, { planDigest, parts: [] }]) expect((await call("POST", `/api/tasks/${id}/plan`, body)).status).toBe(400);
    expect((await call("POST", `/api/tasks/${id}/plan`, { planDigest }, rig!.usageAuth())).status).toBe(403);
    expect((await approve("nope", planDigest)).status).toBe(404);
    expect(count("tasks")).toBe(1);
  });
});

describe("createParts", () => {
  const base: PlanParent = { id: "p", goal: `Implement ${"very ".repeat(120)}long helper, add tests and write a release note`, state: "CREATED", parent_task_id: null, repo_path: null, run_as: null, constraints: [] };
  const run = (p: PlanParent) => {
    const made: Array<Record<string, unknown>> = [];
    const plan = planFor(p, operatorPreview(p.goal, 0), []);
    plan.parts[0]!.proposal = { assistantId: "claude", model: "opus", effort: "high" };
    plan.parts[2]!.proposal = { assistantId: "claude", model: "haiku", effort: "low" };
    createParts(p, plan, { subtasks: { assertCanAdopt: () => {} } as unknown as SubtaskService, create: (i) => { made.push(i as never); return `t${made.length}`; }, attach: () => {} });
    return made;
  };
  it("gives each part its own model, and no model to a part without a clear winner", () => {
    expect(run(base).map((m) => (m.overrides as { model: string } | undefined)?.model)).toEqual(["opus", undefined, "haiku"]);
  });
  it("hands over the part's whole goal, not the preview's display cut", () => {
    const goal = run(base)[0]!.goal as string;
    expect(goal.length).toBeGreaterThan(500);
    expect(goal.endsWith("long helper")).toBe(true);
  });
  it("keeps the parent's agent user, and mentions a shared tree only when there is one", () => {
    expect(run({ ...base, run_as: "agent", repo_path: "/r" })[1]).toMatchObject({ runAs: "agent", repoPath: "/r", constraints: [expect.stringContaining("already in this working tree"), expect.any(String)] });
    expect(run(base)[1]!.runAs).toBeUndefined();
    expect(JSON.stringify(run(base))).not.toContain("working tree");
  });
});
