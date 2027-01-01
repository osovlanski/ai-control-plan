/** `decisions.sites.task-classifier.mode: applied` through the real API. The transport is always a fake; no key, no spend. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig, type ResolvedConfig } from "../src/config.js";
import { reserveTaskJudge } from "../src/modules/task-judge-budget.js";
import { bootRig, type Rig } from "./helpers/composer-cockpit.js";

const KEY = "FAKE-jev-not-real";
const LEVELS = ["trivial", "small", "moderate", "large", "architectural"];
const QUESTION = "Explain in one short sentence why 2 + 3 = 5. Do not use tools, inspect files, or modify anything.";
const jev = (level: string, stakes: number | null = 0.02) => vi.fn<typeof fetch>(async () => Response.json({
  model: "jev-1.16.0", usage: { input_tokens: 400 },
  answers: {
    complexity: { type: "score", confidence: 0.9, legend: Object.fromEntries(LEVELS.map((l, i) => [i, l])), probabilities: Object.fromEntries(LEVELS.map((l, i) => [i, l === level ? 0.9 : 0.025])) },
    ...(stakes === null ? {} : { high_stakes: { type: "noul", noul: stakes } }),
  },
}));

let rig: Rig | undefined;
beforeEach(() => { vi.stubEnv("JEV_TEST_KEY", KEY); });
afterEach(async () => { await rig?.built.orchestrator.shutdown(); await rig?.close(); rig = undefined; vi.unstubAllEnvs(); });
const boot = async (taskSizeFetch: typeof fetch, mode: "off" | "shadow" | "applied" = "applied", dailyCapUsd = 0.5) => {
  rig = await bootRig({
    enabled: true, serverDeps: { taskSizeFetch },
    assistants: { "personal-claude": { provider: "fake", options: { harness: "claude-code", models: [{ id: "opus" }, { id: "sonnet" }] } } } as unknown as ResolvedConfig["assistants"],
    configure: (c) => { c.decisions.typesafeApiKeyRef = "JEV_TEST_KEY"; c.decisions.sites["task-classifier"] = { mode, dailyCapUsd }; },
  });
};
const call = async (url: string, payload: object) => {
  const res = await rig!.built.app.inject({ method: "POST", url, headers: rig!.auth(), payload });
  return { status: res.statusCode, body: res.json() };
};
const create = async (goal: string, more: object = {}) => {
  const res = await call("/api/tasks", { goal, ...more });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.taskId as string;
};
const routed = async (id: string) => { const { body } = await call(`/api/tasks/${id}/route`, {}); return body.explanation ?? body; };
const rows = () => rig!.db.prepare("SELECT outcome, level, high_stakes AS stakes, cost_nano AS cost FROM task_size_answers ORDER BY id").all();

describe("the size of a task by its meaning", () => {
  it("does not ask about a create that fails local validation", async () => {
    const sent = jev("trivial");
    await boot(sent);
    expect((await call("/api/tasks", { goal: QUESTION, overrides: { model: " " } })).status).toBe(400);
    expect(sent).not.toHaveBeenCalled();
  });

  it("previews, creates and runs the same model, and asks once", async () => {
    const sent = jev("trivial"); await boot(sent);
    const preview = await call("/api/tasks/preview", { goal: QUESTION, repoPath: rig!.repo });
    expect(preview.body.explanation).toMatchObject({ modelSelection: { selector: "sonnet", source: "task-size" }, taskSize: { size: "small", rule: "judged" } });
    const id = await create(QUESTION, { repoPath: rig!.repo, draftId: preview.body.draftId });
    expect((await call(`/api/tasks/${id}/start`, {})).status).toBe(200);
    await rig!.built.orchestrator.waitForSettled(id);
    expect(rig!.db.prepare("SELECT model_requested AS model, model_requested_source AS source FROM runs WHERE task_id = ?").get(id)).toEqual({ model: "sonnet", source: "task-size" });
    expect(sent).toHaveBeenCalledTimes(1);
    expect(rows()).toEqual([{ outcome: "answered", level: "trivial", stakes: 0.02, cost: 16_800 }]);
    expect(JSON.stringify(rig!.db.prepare("SELECT * FROM task_size_answers").all())).not.toContain("Explain");
  });

  it("sends hard work that reads small to the default model at high effort", async () => {
    await boot(jev("large"));
    const explanation = await routed(await create("How can two workers claim the same job even though each takes a lock first?"));
    expect(explanation).toMatchObject({ modelSelection: { selector: "opus" }, taskSize: { size: "hard", rule: "judged" }, modelRecommendation: { effortPlan: { level: "high" } } });
  });

  it("holds a small task back when a mistake is hard to undo, or that was not answered", async () => {
    await boot(jev("trivial", 0.9));
    expect((await routed(await create(QUESTION))).taskSize).toMatchObject({ size: "normal", rule: "judged-high-stakes" });
    await rig!.built.orchestrator.shutdown(); await rig!.close();
    await boot(jev("trivial", null));
    expect((await routed(await create(QUESTION))).taskSize).toMatchObject({ size: "normal", rule: "judged-high-stakes" });
  });

  it("does not take a short follow-up for a small task", async () => {
    await boot(jev("trivial"));
    const first = await create(QUESTION);
    expect((await routed(first)).taskSize.size).toBe("small");
    expect((await routed(await create("yes, do it", { conversationId: first }))).taskSize).toMatchObject({ size: "normal", rule: "not-shown-small" });
  });

  it.each([
    ["an error", vi.fn<typeof fetch>(async () => Response.json({ detail: KEY }, { status: 500 }))],
    ["a lost connection", vi.fn<typeof fetch>(async () => { throw new Error("lost"); })],
    ["a malformed answer", vi.fn<typeof fetch>(async () => Response.json({ answers: { complexity: { type: "score" } } }))],
  ])("lets the words decide after %s, and does not ask the same again", async (_why, sent) => {
    sent.mockClear(); await boot(sent);
    for (let i = 0; i < 2; i++) expect((await routed(await create(QUESTION))).taskSize).toMatchObject({ size: "normal", rule: "wide-or-hard" });
    expect(sent).toHaveBeenCalledTimes(1);
    expect(rows()).toEqual([expect.objectContaining({ outcome: "failed", level: null })]);
  });

  it.each(["off", "shadow"] as const)("asks nothing before routing and changes nothing in %s", async (mode) => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("shadow transport"); }));
    try {
      const sent = jev("trivial"); await boot(sent, mode);
      expect((await routed(await create(QUESTION))).taskSize).toMatchObject({ size: "normal", rule: "wide-or-hard" });
      expect(sent).not.toHaveBeenCalled(); expect(rows()).toEqual([]);
    } finally { vi.unstubAllGlobals(); }
  });

  it("shares one daily cap with the shadow", async () => {
    const sent = jev("trivial"); await boot(sent, "applied", 0.0003);
    await create(QUESTION); expect(sent).toHaveBeenCalledTimes(1);
    const id = rig!.built.tasks.create({ goal: "x" }).taskId;
    const ask = { taskId: id, reserveNano: 290_000, capNano: 300_000, now: new Date() };
    expect(reserveTaskJudge(rig!.db, ask)).toBe("daily-cap"); // 16,800 are spent in the other ledger
    expect(reserveTaskJudge(rig!.db, { ...ask, reserveNano: 280_000 })).toBeUndefined();
    await create("Another question"); expect(sent).toHaveBeenCalledTimes(1);
  });
});

it("decides which tasks start on Sonnet when the project has checks: a normal one does, one it calls large does not", async () => {
  for (const [level, selector, effort] of [["moderate", "sonnet", "medium"], ["large", "opus", "high"]] as const) {
    await boot(jev(level));
    Object.assign(rig!.config.models, { clearTaskRule: "with-checks" }); rig!.config.models.selection.applyEffort = true; rig!.config.execution.harnessModes.single = true;
    writeFileSync(join(rig!.repo, "package.json"), JSON.stringify({ packageManager: "npm@10.0.0", scripts: { test: "node -e 0" } }));
    const explanation = await routed(await create("Make the date screen nicer to use and handle the empty case", { repoPath: rig!.repo }));
    expect(explanation.modelSelection.selector, level).toBe(selector);
    if (level === "large") expect(explanation.taskClear).toMatchObject({ shadow: true, held: "hard-task" });
    expect(explanation.taskClear.choice?.effort ?? explanation.modelRecommendation.effortPlan.level).toBe(effort);
    await rig!.built.orchestrator.shutdown(); await rig!.close(); rig = undefined;
  }
});

it("applied needs the key reference, like shadow", () => {
  const home = mkdtempSync(join(tmpdir(), "size-judge-"));
  const load = (extra = "") => {
    mkdirSync(join(home, "personal"), { recursive: true });
    writeFileSync(join(home, "personal", "config.yaml"), `workspace: personal\nassistants: {}\ndecisions:\n${extra}  sites:\n    task-classifier: { mode: applied }\n`);
    return loadConfig({ AGENT_PLANE_HOME: home });
  };
  try {
    expect(() => load()).toThrow(/mode applied needs decisions.typesafeApiKeyRef/);
    expect(load("  typesafeApiKeyRef: JEV_TEST_KEY\n").decisions.sites["task-classifier"].mode).toBe("applied");
  } finally { rmSync(home, { recursive: true, force: true }); }
});
