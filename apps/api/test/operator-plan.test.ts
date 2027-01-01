/**
 * Model split slice 5b (API 2.47): the plan of one task, and its approval. Approving creates every
 * part as a subtask with the model the person saw, or nothing at all, and starts none of them.
 */
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AA_NORMALIZATION_VERSION, type AssistantId, type CapabilityManifest } from "@agent-plane/core";
import type { ResolvedConfig } from "../src/config.js";
import type { CatalogObservation, CatalogSource } from "../src/modules/model-catalog.js";
import { createParts, planFor, type PlanAssistant, type PlanParent, type TaskPlan } from "../src/modules/operator-plan.js";
import { operatorPreview } from "../src/modules/operator-preview.js";
import { standingCandidates, standingDefault, type PreviewRecommender } from "../src/modules/operator-preview-models.js";
import type { SubtaskService } from "../src/modules/subtasks.js";
import { bootRig, type Rig, type RigOptions } from "./helpers/composer-cockpit.js";
import { eventually } from "./helpers/wait.js";

const GOAL = "Implement the quota helper, add regression tests, review the diff";
const A = "fake-a" as AssistantId;
let rig: Rig | undefined;
afterEach(async () => { await rig?.built.orchestrator.shutdown(); await rig?.close(); rig = undefined; vi.restoreAllMocks(); });

/** A fake model with a general score, so every part of GOAL can rank it. */
const scored = (modelId: string, normalized: number): CatalogSource => ({
  name: `test-benchmark-${modelId}`,
  collect: async () => {
    const provenance = { source: "external:artificial-analysis" as const, tier: "external-benchmark" as const, observedAt: new Date(Date.now() - 86_400_000).toISOString(),
      benchmark: { release: "intelligence-index-4.3", category: "general" }, normalizationVersion: AA_NORMALIZATION_VERSION, attribution: "test" };
    return { observations: [{ modelId, provider: "fake", provenance, benchmarks: [{ dimension: "general" as const, normalized, raw: { metric: "artificial_analysis_intelligence_index", value: normalized * 100, unit: "index-0-100" },
      sourceModelId: modelId, normalizationVersion: AA_NORMALIZATION_VERSION, provenance, freshness: "fresh" as const }] } satisfies CatalogObservation] };
  },
});
const evidence = scored("fake-1", 0.8);
async function boot(options: RigOptions = {}) {
  rig = await bootRig({ assistants: { [A]: { provider: "fake" } }, enabled: false, ...options,
    configure: (c) => { c.models.selection.baseConfigAttestedAt = new Date(Date.now() - 86_400_000).toISOString(); options.configure?.(c); },
    serverDeps: { modelCatalogSources: [evidence], ...options.serverDeps } });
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
/** The fake agent writes no files. This one leaves a file behind, as a real one does, when `writes` says so of its prompt. */
const agentsWrite = (writes: (prompt: string) => boolean) => {
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  const adapter = rig!.built.registry.adapter(A);
  const start = adapter.start.bind(adapter);
  let n = 0;
  vi.spyOn(adapter, "start").mockImplementation(async (run, ...rest) => {
    if (writes(run.prompt)) writeFileSync(join(run.workdir, `part-${++n}.txt`), `${n}\n`);
    return start(run, ...rest);
  });
};
const git = (...args: string[]) => execFileSync("git", ["-C", rig!.repo, ...args], { stdio: "pipe" });
const count = (t: string) => (rig!.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;

describe("GET /api/tasks/:id/plan", () => {
  it("refuses to split a mission with a required app before creating any part", async () => {
    const { repo } = await boot();
    const created = await call("POST", "/api/tasks", { goal: GOAL, repoPath: repo, requiredAppId: "diy" });
    expect(created.status).toBe(201);
    const id = created.body.taskId;
    const preview = await plan(id);
    const result = await approve(id, preview.planDigest);
    expect([result.status, count("tasks"), count("runs")]).toEqual([409, 1, 0]);
    expect(preview.blockedBy).toBe("required_app");
    expect(result.body.reason).toBe("required_app");
    expect(result.body.error).toMatch(/one mission/);
  });

  it("shows the parts with their models, writes nothing, and answers the same digest twice", async () => {
    await boot();
    const id = parent();
    const before = [count("tasks"), count("runs"), count("routing_decisions"), count("wait_conditions")];
    const p = await plan(id);
    expect(p.blockedBy).toBeNull();
    expect(p.parts.map((x) => [x.id, x.profile, x.modelStatus, x.proposal?.model])).toEqual([
      ["code", "best-quality", "ranked", "fake-1"], ["tests", "auto", "ranked", "fake-1"]]);
    // The review is not a part. This rig has no assistant that can review in isolation, and the author is no substitute.
    expect(p.review).toEqual({ goal: "review the diff", after: ["code", "tests"], status: "no-eligible-reviewer", reviewers: [] });
    expect((await plan(id)).planDigest).toBe(p.planDigest);
    expect([count("tasks"), count("runs"), count("routing_decisions"), count("wait_conditions")]).toEqual(before);
    expect((await call("GET", "/api/tasks/nope/plan")).status).toBe(404);
  });

  it("names the model an unranked part would run on, the one its start is composed with, and leaves it out of the approval", async () => {
    let cfg!: ResolvedConfig;
    await boot({ enabled: true, configure: (c) => { cfg = c; }, serverDeps: { modelCatalogSources: [] } });
    const id = parent();
    const p = await plan(id);
    expect(p.parts.map((x) => [x.modelStatus, x.proposal, x.expected])).toEqual([
      ["no-evidence", null, { assistantId: A, model: "fake-1" }], ["no-evidence", null, { assistantId: A, model: "fake-1" }]]);
    cfg.composer.enabled = false; // without the composer the CLI picks its own model, so none is named
    const bare = await plan(id);
    expect(bare.parts.map((x) => x.expected)).toEqual([null, null]);
    expect(bare.planDigest).toBe(p.planDigest);
    cfg.composer.enabled = true;
    await approve(id, p.planDigest);
    const child = (await plan(id)).subtaskIds[0]!;
    expect(rig!.built.tasks.get(child)!.intent_json).not.toContain("fake-1");
    const composed = (await call("POST", `/api/tasks/${child}/compose`, {})).body;
    expect(composed.specDraft.model.primary.id).toBe("fake-1");
  });

  it("names no default for a ranked part, or while something else decides the model", async () => {
    let cfg!: ResolvedConfig;
    await boot({ enabled: true, configure: (c) => { cfg = c; } });
    expect((await plan(parent())).parts.map((x) => x.expected)).toEqual([null, null]);
    const deps = { db: rig!.db, config: cfg, registry: rig!.built.registry, now: () => new Date() };
    expect(standingDefault(deps, { goal: "Add a dark mode", constraints: [], profile: "auto" })).toEqual({ assistantId: A, model: "fake-1" });
    deps.config.models.selection.enabled = true;
    expect(standingDefault(deps, { goal: "Add a dark mode", constraints: [], profile: "auto" })).toBeNull();
    deps.config.models.selection.enabled = false;
    deps.config.models.costRouting = { preferLowerCost: true };
    expect(standingDefault(deps, { goal: "Add a dark mode", constraints: [], profile: "auto" })).toBeNull();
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
    const [code, tests] = res.body.parts;
    expect(res.body.parts.map((p: Record<string, unknown>) => [p.phase, p.dependsOn, p.assistantId, p.model])).toEqual([
      ["code", [], A, "fake-1"], ["tests", [code.taskId], A, "fake-1"]]);
    expect(count("task_reviews")).toBe(0);
    const row = (t: string) => rig!.built.tasks.get(t)!;
    expect([code, tests].map((p) => row(p.taskId).state)).toEqual(["CREATED", "WAITING_RESOURCE"]);
    expect(row(tests.taskId)).toMatchObject({ parent_task_id: id, repo_path: rig!.repo, goal: "add regression tests" });
    expect(JSON.parse(row(code.taskId).intent_json)).toMatchObject({ profile: "best-quality", overrides: { assistantId: A, model: "fake-1" } });
    const rules = rig!.built.tasks.envelope(tests.taskId).constraints;
    expect(rules).toEqual(expect.arrayContaining(["no new deps", expect.stringContaining(`part 2 of 2 of a larger request: "${GOAL}"`)]));
    expect(row(id).state).toBe("CREATED");
    expect(start).not.toHaveBeenCalled();
    expect(count("runs")).toBe(0);
  });

  it("runs the whole chain, each part under its approved model, once the first part is started", async () => {
    await boot();
    agentsWrite(() => true);
    const id = parent();
    const { parts } = (await approve(id, (await plan(id)).planDigest)).body as { parts: Array<{ taskId: string }> };
    expect((await call("POST", `/api/tasks/${parts[0]!.taskId}/start`, {})).status).toBe(200);
    await eventually(() => expect(rig!.built.tasks.get(parts[1]!.taskId)!.state).toBe("COMPLETED"), { interval: 25 });
    const models = rig!.db.prepare("SELECT model_requested AS m, model_requested_source AS s FROM runs").all();
    expect(models).toEqual(Array(2).fill({ m: "fake-1", s: "task-override" }));
  });

  it("every part runs at the effort its plan showed, whatever the whole request says", async () => {
    await boot({ configure: (c) => { c.execution.harnessModes.single = true; c.models.selection.applyEffort = true; } });
    agentsWrite(() => true);
    // "Implement" and "review" in the whole request used to lift the tests part from medium to high.
    const id = parent("Implement the quota helper, add regression tests, review the diff and write a short release note");
    const shown = await plan(id);
    expect(shown.parts.map((p) => [p.id, p.effort])).toEqual([["code", "high"], ["tests", "medium"], ["docs", "low"]]);
    const { parts } = (await approve(id, shown.planDigest)).body as { parts: Array<{ taskId: string }> };
    expect((await call("POST", `/api/tasks/${parts[0]!.taskId}/start`, {})).status).toBe(200);
    await eventually(() => expect(rig!.built.tasks.get(parts[2]!.taskId)!.state).toBe("COMPLETED"), { interval: 25 });
    const planned = parts.map((p) => (rig!.db.prepare("SELECT json_extract(explanation, '$.modelRecommendation.effortPlan.level') AS level FROM routing_decisions WHERE task_id = ? ORDER BY id DESC").get(p.taskId) as { level: string }).level);
    expect(planned).toEqual(shown.parts.map((p) => p.effort));
  });

  describe.each([false, true])("a part that finished without changing a file (Harness=%s)", (harness) => {
    const begin = async (writes: (goal: string) => boolean) => {
      await boot({ configure: (c) => { c.execution.harnessModes.single = harness; } });
      agentsWrite(writes);
      const id = parent("Implement the quota helper, add regression tests and write a short release note");
      const { parts } = (await approve(id, (await plan(id)).planDigest)).body as { parts: Array<{ taskId: string }> };
      expect((await call("POST", `/api/tasks/${parts[0]!.taskId}/start`, {})).status).toBe(200);
      return parts.map((p) => p.taskId);
    };
    const task = (id: string) => rig!.built.tasks.get(id)!;
    const reaches = (id: string, state: string) => eventually(() => expect(task(id).state).toBe(state), { interval: 25 });

    it("holds the next part for its owner, and nothing after it runs", async () => {
      const [code, tests, docs] = await begin(() => false) as [string, string, string];
      await reaches(tests, "WAITING_INPUT");
      expect(task(code).state).toBe("COMPLETED");
      expect(task(tests).pause_kind).toBe("dependency_unchanged");
      expect(task(docs).state).toBe("WAITING_RESOURCE");
      expect(count("runs")).toBe(1);
      expect(JSON.stringify(rig!.built.scheduler.events(tests))).toContain(`${code} completed without changing any file`);
      expect((await call("GET", `/api/tasks/${tests}`)).body.status.text).toBe("The part before it changed no files, waiting for you");
    });

    it("starts anyway when the owner says so, and the check still guards the part after that", async () => {
      const [, tests, docs] = await begin(() => false) as [string, string, string];
      await reaches(tests, "WAITING_INPUT");
      const wait = await call("POST", `/api/tasks/${tests}/wait`, { kind: "time", notBefore: new Date(Date.now() + 60_000).toISOString() });
      expect((await call("POST", `/api/tasks/${tests}/run-now`, { generation: wait.body.generation })).status).toBe(200);
      await reaches(tests, "COMPLETED");
      await reaches(docs, "WAITING_INPUT");
      expect(task(docs).pause_kind).toBe("dependency_unchanged");
      expect(count("runs")).toBe(2);
    });

    it("can be cancelled instead", async () => {
      const [, tests] = await begin(() => false) as [string, string];
      await reaches(tests, "WAITING_INPUT");
      expect((await call("POST", `/api/tasks/${tests}/cancel`, {})).status).toBe(200);
      expect(task(tests).state).toBe("CANCELLED");
    });

    it("does not hold a chain whose parts did their work, also when the docs part only answers in text", async () => {
      const [, , docs] = await begin((prompt) => !/part 3 of 3/.test(prompt)) as [string, string, string];
      await reaches(docs, "COMPLETED");
      expect(count("runs")).toBe(3);
    });
  });

  it("a second approval creates nothing and names the parts that exist", async () => {
    await boot();
    const id = parent();
    const { planDigest } = await plan(id);
    const first = await approve(id, planDigest);
    const again = await approve(id, planDigest);
    expect(again).toMatchObject({ status: 409, body: { reason: "already_split" } });
    expect(again.body.plan.subtaskIds).toEqual(first.body.parts.map((p: { taskId: string }) => p.taskId));
    expect(count("tasks")).toBe(3);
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
    await boot({ configure: (c) => { c.subtasks = { maxChildren: 1 }; } });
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
    for (const body of [{}, { planDigest: "x" }, { planDigest, parts: [] }, { planDigest, reviewLoop: "yes" }]) expect((await call("POST", `/api/tasks/${id}/plan`, body)).status).toBe(400);
    expect((await call("POST", `/api/tasks/${id}/plan`, { planDigest }, rig!.usageAuth())).status).toBe(403);
    expect((await approve("nope", planDigest)).status).toBe(404);
    expect(count("tasks")).toBe(1);
  });
});

describe("the plan's review, through the real routes", () => {
  it("forecasts the reviewer the reviews route then picks from who really ran", async () => {
    const B = "fake-b" as AssistantId;
    await boot({
      assistants: { [A]: { provider: "fake", options: { harness: "claude-code", reviewIsolation: true } }, [B]: { provider: "fake", options: { harness: "codex", reviewIsolation: true, models: [{ id: "fake-2" }] } } },
      serverDeps: { modelCatalogSources: [evidence, scored("fake-2", 0.2)] },
    });
    for (const [k, v] of [["user.name", "Test"], ["user.email", "test@example.invalid"]]) execFileSync("git", ["-C", rig!.repo, "config", k!, v!]);
    const id = parent(GOAL, { constraints: ["Write [FAKE:WRITE:feature.txt]"] });
    const p = await plan(id);
    expect(p.parts.map((x) => x.proposal?.assistantId)).toEqual([A, A]);
    expect(p.review).toMatchObject({ status: "expected", reviewers: [B] });
    const [code, tests] = (await approve(id, p.planDigest)).body.parts as Array<{ taskId: string }>;
    expect((await call("POST", `/api/tasks/${code!.taskId}/start`, {})).status).toBe(200);
    await eventually(() => expect(rig!.built.tasks.get(tests!.taskId)!.state).toBe("COMPLETED"), { interval: 25 });
    // Nothing asked for a review, so there is none.
    expect(count("task_reviews")).toBe(0);
    const asked = await call("POST", `/api/tasks/${code!.taskId}/reviews`, {});
    expect(asked, JSON.stringify(asked.body)).toMatchObject({ status: 201, body: { assistantId: B } });
    await eventually(() => expect(rig!.built.tasks.get(asked.body.reviewTaskId)!.state).toBe("COMPLETED"), { interval: 25 });
  });
});

describe("the plan names only an assistant that routing accepts", () => {
  const B = "fake-b" as AssistantId;
  // A Codex harness gets a partial profile, so this policy keeps it from ordinary work but not from a review.
  const assistants = { [A]: { provider: "fake", options: { harness: "claude-code", reviewIsolation: true } }, [B]: { provider: "fake", options: { harness: "codex", reviewIsolation: true } } };
  const strict = (c: Rig["config"]) => { c.composer.policy.permitAmbient = false; c.composer.policy.permitPartial = false; c.policy.approvalMode = "prompt-on-escalation"; };
  const verdicts = (candidates: Array<{ assistantId: unknown; passedFilters: boolean; filterFailures: string[] }>) => candidates.map((c) => [String(c.assistantId), c.passedFilters, c.filterFailures]);
  const agree = () => {
    const forecast = verdicts(standingCandidates({ db: rig!.db, config: rig!.config, registry: rig!.built.registry, now: () => new Date() }, "auto", "work"));
    expect(forecast).toEqual(verdicts(rig!.built.orchestrator.routeTask(parent("Add it"), "intake").explanation.candidates));
    return forecast;
  };

  it("proposes nobody when only a partial profile is left, and still counts it as a reviewer", async () => {
    await boot({ assistants, enabled: true, configure: strict });
    rig!.db.prepare("UPDATE assistants SET operator_state = 'disabled' WHERE id = ?").run(A);
    expect(agree()).toEqual([[A, false, ["disabled by operator"]], [B, false, ["profile is partial and partial is not permitted"]]]);
    const p = await plan(parent());
    expect(p.parts.map((x) => x.proposal)).toEqual([null, null]);
    expect(p.review).toMatchObject({ status: "undecided" });
  });

  it("proposes the assistant with a full profile, and the partial one as its reviewer", async () => {
    await boot({ assistants: { ...assistants, [B]: { provider: "fake", options: { ...assistants[B]!.options, models: [{ id: "fake-2" }] } } }, enabled: true, configure: strict,
      serverDeps: { modelCatalogSources: [scored("fake-1", 0.2), scored("fake-2", 0.8)] } });
    agree();
    const p = await plan(parent());
    expect(p.parts.map((x) => x.proposal?.assistantId)).toEqual([A, A]);
    expect(p.review).toMatchObject({ status: "expected", reviewers: [B] });
  });

  it("keeps a partial profile where the policy permits it", async () => {
    await boot({ assistants, enabled: true, configure: (c) => { strict(c); c.composer.policy.permitPartial = true; } });
    expect(agree()).toEqual([[A, true, []], [B, true, []]]);
  });

  it("drops an assistant whose runtime cannot enforce the approval mode, for work and for a review", async () => {
    await boot({ assistants, enabled: true, configure: strict });
    // No fake refuses a mode, so the row stands in for a runtime that has no approval relay.
    const list = rig!.built.registry.list.bind(rig!.built.registry);
    vi.spyOn(rig!.built.registry, "list").mockImplementation(() => list().map((a) => (a.id === B ? { ...a, provider: "openai" } : a)));
    expect(agree()[1]![2]).toContain("runtime cannot enforce prompt-on-escalation approval mode");
    const review = verdicts(standingCandidates({ db: rig!.db, config: rig!.config, registry: rig!.built.registry, now: () => new Date() }, "auto", "review"));
    expect(review).toEqual([[A, true, []], [B, false, ["runtime cannot enforce prompt-on-escalation approval mode"]]]);
  });
});

describe("createParts", () => {
  const base: PlanParent = { id: "p", goal: `Implement ${"very ".repeat(120)}long helper, add tests and write a release note`, state: "CREATED", parent_task_id: null, repo_path: null, run_as: null, constraints: [] };
  const run = (p: PlanParent) => {
    const made: Array<Record<string, unknown>> = [];
    const plan = planFor(p, operatorPreview(p.goal, 0), [], { assistants: [], checksRun: true, loopOn: () => null });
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

describe("the plan's review", () => {
  const isolated = { harness: { reviewIsolation: true } } as unknown as CapabilityManifest;
  const claude = { id: "claude", provider: "anthropic", manifest: isolated, eligible: true };
  const codex = { id: "codex", provider: "openai", manifest: isolated, eligible: true };
  const base: PlanParent = { id: "p", goal: GOAL, state: "CREATED", parent_task_id: null, repo_path: "/r", run_as: null, constraints: [] };
  const run = (assistants: PlanAssistant[], authors: Array<string | null>, p: Partial<PlanParent> = {}) => {
    const parent = { ...base, ...p };
    const preview = operatorPreview(parent.goal, 0, (() => undefined) satisfies PreviewRecommender);
    authors.forEach((a, i) => { if (a) preview.phases[i]!.proposal = { assistantId: a, model: "m", effort: null }; });
    return planFor(parent, preview, [], { assistants, checksRun: true, loopOn: () => null });
  };
  const forecast = (...args: Parameters<typeof run>) => { const r = run(...args).review!; return [r.status, ...r.reviewers]; };

  it("goes to a vendor that writes none of the parts, and never falls back to an author", () => {
    expect(forecast([claude, codex], ["claude", "claude"])).toEqual(["expected", "codex"]);
    expect(forecast([claude, codex], ["codex", "codex"])).toEqual(["expected", "claude"]);
    expect(forecast([claude, codex], ["claude", "codex"])).toEqual(["no-eligible-reviewer"]);
    expect(forecast([claude], ["claude", "claude"])).toEqual(["no-eligible-reviewer"]);
  });
  it("counts only an assistant that is available and can review in isolation", () => {
    expect(forecast([claude, { ...codex, eligible: false }], ["claude", "claude"])).toEqual(["no-eligible-reviewer"]);
    expect(forecast([claude, { ...codex, manifest: null }], ["claude", "claude"])).toEqual(["no-eligible-reviewer"]);
  });
  it("names nobody while a part has no model, but still rules out the vendors already named", () => {
    expect(forecast([claude, codex], ["claude", null])).toEqual(["undecided"]);
    expect(forecast([claude, codex], [null, null])).toEqual(["undecided"]);
    expect(forecast([claude], ["claude", null])).toEqual(["no-eligible-reviewer"]);
  });
  it("says when the reviews route would refuse the work itself", () => {
    expect(forecast([claude, codex], ["claude", "claude"], { repo_path: null })).toEqual(["no_repository"]);
    expect(forecast([claude, codex], ["claude", "claude"], { run_as: "agent" })).toEqual(["agent_lane_unsupported"]);
  });
  it("comes after every part, also a docs part that was asked for after it", () => {
    const p = run([claude, codex], [], { goal: "Implement the helper, review the diff, write release notes" });
    expect(p.parts.map((x) => [x.id, x.dependsOn])).toEqual([["code", []], ["docs", ["code"]]]);
    expect(p.review!.after).toEqual(["code", "docs"]);
    expect(run([claude, codex], [], { goal: "Implement the helper, review the diff" })).toMatchObject({ blockedBy: null, parts: [{ id: "code" }], review: { after: ["code"] } });
  });
  it("stays an ordinary read-only part when nothing in the plan was written before it", () => {
    const p = run([claude, codex], [], { goal: "Review the current module, write release notes" });
    expect(p.parts.map((x) => [x.id, x.readOnly])).toEqual([["review", true], ["docs", false]]);
    expect(p.review).toBeNull();
  });
  it("a changed forecast does not change the digest, because an approval creates the same parts", () => {
    expect(run([claude], ["claude", "claude"]).planDigest).toBe(run([claude, codex], ["claude", "claude"]).planDigest);
    expect(run([codex], ["codex", "claude"]).planDigest).not.toBe(run([codex], ["claude", "claude"]).planDigest);
  });
});

describe("the plan's team", () => {
  const isolated = { harness: { reviewIsolation: true } } as unknown as CapabilityManifest;
  const both = [{ id: "claude", provider: "anthropic", manifest: isolated, eligible: true }, { id: "codex", provider: "openai", manifest: isolated, eligible: true }];
  const team = (goal: string, p: Partial<PlanParent> = {}, ctx: object = {}, subtaskIds: string[] = []) => {
    const parent: PlanParent = { id: "p", goal, state: "CREATED", parent_task_id: null, repo_path: "/r", run_as: null, constraints: [], ...p };
    return planFor(parent, operatorPreview(goal, 0), subtaskIds, { assistants: both, checksRun: true, loopOn: () => null, ...ctx }).team;
  };

  it("proposes a second vendor only for a change that asks for it, is hard to undo or touches a sensitive area", () => {
    const why = (goal: string) => team(goal)!.because;
    expect(why("Implement the helper, add tests, review the diff")).toEqual(["review_requested"]);
    expect(why("Implement the helper, add tests")).toEqual([]);
    expect(why("Fix the typo in the readme")).toEqual([]);
    expect(why("Add a migration for the sessions table")).toEqual(["sensitive_area"]);
    expect(why("Add a permissions check to the review page")).toEqual(["sensitive_area"]);
    expect(why("Change the auth middleware")).toEqual(["sensitive_area"]);
    expect(why("Fix the script and drop the old users table")).toEqual(["high_stakes"]);
    expect(why("תקן את ההרשאות של המשתמש")).toEqual(["sensitive_area"]);
    expect(team("Implement the helper, add tests")!.tier).toBe("solo");
    expect(team("Add a migration for the sessions table")!.tier).toBe("pair");
  });
  it("proposes nobody for work that changes nothing", () => {
    for (const goal of ["Explain why the migration failed", "Review the auth module", "הסבר איך עובדות ההרשאות", "Fix nothing, do not change the auth code", "Research the scheduler, write release notes"]) {
      expect(team(goal)!.because, goal).toEqual([]);
    }
  });
  it("names no author for a task that is not split, because its route is decided at start", () => {
    expect(team("Add a migration for the sessions table")!.review).toEqual({ status: "undecided", reviewers: [] });
  });
  it("says why a loop would be refused, and where one already is", () => {
    const goal = "Add a migration for the sessions table";
    const blocked = (...a: [Partial<PlanParent>?, object?]) => team(goal, ...a)!.loop.blockedBy;
    expect(blocked()).toBeNull();
    expect(blocked({}, { checksRun: false })).toBe("no_plane_checks");
    expect(blocked({ repo_path: null })).toBe("no_repository");
    expect(team(goal, {}, { loopOn: (ids: string[]) => ids.at(-1) }, ["a", "b"])!.loop.taskId).toBe("b");
  });
  it("is no proposal for a part or for work that started", () => {
    expect(team("Add a migration", { parent_task_id: "x" })).toBeNull();
    expect(team("Add a migration", { state: "RUNNING" })).toBeNull();
  });
});
