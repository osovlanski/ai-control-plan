/**
 * Reviews (API 2.48): one assistant reads another's finished work at one commit. Driven over HTTP on
 * both execution paths with fake assistants standing in for Claude Code and Codex; nothing here
 * calls a provider. `[FAKE:…]` markers in the goal script both sides: the implementer writes files,
 * and the reviewer, whose prompt quotes that goal, sends the report.
 */
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sizeOf, type AssistantId, type RunSpec, type TaskReviews } from "@agent-plane/core";
import { NOT_INDEPENDENT, NOT_ISOLATED } from "../src/modules/review-rules.js";
import type { ResolvedConfig } from "../src/config.js";
import { bootRig, type Rig } from "./helpers/composer-cockpit.js";
import { eventually } from "./helpers/wait.js";

const CLAUDE = "impl" as AssistantId, CODEX = "reviewer" as AssistantId, CLAUDE2 = "impl2" as AssistantId;
const claude = { provider: "fake", options: { harness: "claude-code", reviewIsolation: true } };
const codex = { provider: "fake", options: { harness: "codex", reviewIsolation: true } };
let rig: Rig;
let runs: Array<{ assistant: string; run: RunSpec }>;

async function boot(opts: { harness?: boolean; assistants?: ResolvedConfig["assistants"]; checks?: string; configure?: (c: ResolvedConfig) => void; requireRevision?: boolean } = {}) {
  rig = await bootRig({
    assistants: opts.assistants ?? { [CLAUDE]: claude, [CODEX]: codex }, enabled: opts.requireRevision === true, requireRevision: opts.requireRevision,
    configure: (c) => { c.execution.harnessModes.single = opts.harness ?? true; opts.configure?.(c); },
  });
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  if (opts.checks) {
    writeFileSync(join(rig.repo, "package.json"), JSON.stringify({ name: "x", packageManager: "npm@10.0.0", scripts: { test: opts.checks } }));
    // npm leaves `.npm/` in the worktree it runs in. Committed, it would make the finished commit another
    // one than the checks ran on, and the plane rightly would not count them.
    writeFileSync(join(rig.repo, ".gitignore"), ".npm/\n");
    git("add", ".");
    git("commit", "-qm", "scripts");
  }
  runs = [];
  for (const id of Object.keys(rig.config.assistants)) {
    const adapter = rig.built.registry.adapter(id as AssistantId);
    const start = adapter.start.bind(adapter);
    vi.spyOn(adapter, "start").mockImplementation((run) => { runs.push({ assistant: id, run }); return start(run); });
  }
}
afterEach(async () => {
  await rig.built.orchestrator.shutdown();
  await rig.close();
  vi.restoreAllMocks();
});

const git = (...args: string[]) => execFileSync("git", ["-C", rig.repo, ...args], { stdio: "pipe" }).toString().trim();
const report = (over: object = {}) => JSON.stringify({
  schema: "review-report/1", summary: "Read it.", findings: [], criteria: [{ id: "C1", status: "met", note: "ok" }], coverage: ["feature.txt"], limitations: [], score: 9, ...over,
});
const blocker = { id: "F1", severity: "blocking", file: "feature.txt", line: 1, claim: "wrong word", failureScenario: "a reader sees the wrong word", evidence: "reasoned" };
const goal = (body: string | null = report(), extra = "") => `Add the feature [FAKE:WRITE:feature.txt] ${extra} ${body === null ? "" : `[FAKE:REVIEW:${body}]`}`;
const terminal = (id: string) => eventually(() => expect(["COMPLETED", "FAILED", "CANCELLED"]).toContain(rig.built.tasks.get(id)!.state), { interval: 20 });
const post = (id: string, payload: object = {}, headers = rig.auth()) => rig.built.app.inject({ method: "POST", url: `/api/tasks/${id}/reviews`, headers, payload });
const read = async (id: string) => (await rig.built.app.inject({ method: "GET", url: `/api/tasks/${id}/reviews`, headers: rig.auth() })).json<TaskReviews>();
/** A finished target whose work is one commit. */
async function finished(text = goal(), assistantId: AssistantId = CLAUDE) {
  const { taskId } = rig.built.tasks.create({ goal: text, repoPath: rig.repo });
  const res = await rig.built.app.inject({ method: "POST", url: `/api/tasks/${taskId}/start`, headers: rig.auth(), payload: { assistantId } });
  expect(res.statusCode, res.body).toBe(200);
  await terminal(taskId);
  await rig.built.orchestrator.waitForSettled(taskId);
  await rig.built.orchestrator.settled(taskId);
  return taskId;
}
const sized = (models = ["default", "gpt-6-luna", "gpt-6.2-sol", "gpt-6.3-astra"]) => ({
  [CLAUDE]: claude, [CODEX]: { provider: "fake", options: { harness: "codex", reviewIsolation: true, modelEffort: true, models: models.map((id) => ({ id })) } },
}) as unknown as ResolvedConfig["assistants"];

/** Asks for a review and waits for its record to settle. */
async function reviewed(target: string, payload: object = {}) {
  const res = await post(target, payload);
  expect(res.statusCode, res.body).toBe(201);
  const { reviewTaskId } = res.json<{ reviewTaskId: string }>();
  await terminal(reviewTaskId);
  return eventually(async () => {
    const r = (await read(target)).reviews.find((v) => v.reviewTaskId === reviewTaskId)!;
    expect(r.state).not.toBe("running");
    return r;
  });
}

describe.each([true, false])("a review (Harness=%s)", (harness) => {
  it("is picked by the router, reads the commit read-only and isolated, and is bound to it", async () => {
    await boot({ harness });
    const target = await finished();
    const sha = git("rev-parse", `task/${target}`);
    const r = await reviewed(target);
    expect(r).toMatchObject({
      state: "completed", reviewedSha: sha, round: 1, independent: true, freshness: "current", implementers: [CLAUDE],
      requested: { assistantId: CODEX }, observed: { assistantIds: [CODEX] }, report: { score: 9 }, checks: "none",
      verdict: { status: "incomplete", reasons: ["the plane has no completed checks at the reviewed commit"] },
    });
    // auto-approve is this workspace's mode; the review is still read-only.
    const { assistant, run } = runs.at(-1)!;
    expect(rig.config.policy.approvalMode).toBe("auto-approve");
    expect({ assistant, mode: run.permissionPolicy.mode, isolation: run.isolation, profile: run.profile }).toEqual({ assistant: CODEX, mode: "read-only", isolation: "review", profile: undefined });
    expect(runs[0]!.run.isolation).toBeUndefined();
    expect(existsSync(join(run.workdir, "feature.txt"))).toBe(true);
    expect(run.prompt).toContain("+written by impl");
    expect(await read(r.reviewTaskId)).toEqual({ taskId: r.reviewTaskId, reviewOf: target, fixOf: null, loop: null, reviews: [] });
    expect(git("status", "--porcelain")).toBe("");
  });

  it("is invalid when the reviewer writes, or sends no usable report", async () => {
    await boot({ harness });
    const wrote = await reviewed(await finished(goal(report(), "[FAKE:REVIEW_WRITE:sneaky.txt]")));
    expect(wrote).toMatchObject({ state: "invalid", verdict: { status: "invalid" }, report: null });
    expect(wrote.reason).toMatch(/changed its worktree/);
    expect(await reviewed(await finished(goal(null)))).toMatchObject({ state: "invalid", reason: "no review-report block in the final message" });
    expect(await reviewed(await finished(goal(report({ coverage: [] }))))).toMatchObject({ state: "invalid", reason: expect.stringMatching(/coverage/) as unknown });
  });

  it("goes stale when the target moves on, and the next review is another round", async () => {
    await boot({ harness });
    const target = await finished();
    await reviewed(target);
    rig.db.prepare("INSERT INTO checkpoints (id, task_id, at, git_ref, envelope_snapshot, reason) SELECT 'cp_later', target_task_id, '2099-01-01T00:00:00.000Z', base_sha, '{}', 'manual' FROM task_reviews").run();
    expect((await read(target)).reviews[0]).toMatchObject({ freshness: "stale", round: 1 });
    rig.db.prepare("DELETE FROM checkpoints WHERE id = 'cp_later'").run();
    expect(await reviewed(target)).toMatchObject({ round: 2, freshness: "current" });
    expect((await read(target)).reviews.map((r) => r.round)).toEqual([2, 1]);
  });
});

describe("the verdict over HTTP", () => {
  it.each([[CLAUDE, CODEX], [CODEX, CLAUDE]])("passes independent review of %s by %s with met criteria and checks at the same commit", async (author, reviewer) => {
    await boot({ checks: "node -e 0" });
    const target = await finished(goal(), author);
    const r = await reviewed(target);
    expect(r).toMatchObject({
      reviewedSha: git("rev-parse", `task/${target}`), independent: true, implementers: [author],
      observed: { assistantIds: [reviewer] }, checks: "passed", verdict: { status: "pass", reasons: [] },
    });
  });

  it("checks that ran at another commit do not count", async () => {
    await boot({ checks: "node -e \"require('fs').writeFileSync('built.txt','x')\"" });
    expect(await reviewed(await finished())).toMatchObject({ checks: "none", verdict: { status: "incomplete" } });
  });

  it("a high score does not outweigh a blocking finding", async () => {
    await boot({ checks: "node -e 0" });
    const r = await reviewed(await finished(goal(report({ score: 10, findings: [blocker] }))));
    expect(r.verdict).toEqual({ status: "changes_requested", reasons: ["blocking findings: F1"] });
  });

  it("asks the named criteria, and an unanswered one is not a pass", async () => {
    await boot({ checks: "node -e 0" });
    const r = await reviewed(await finished(), { criteria: ["does it", "is it documented"] });
    expect(r.criteria).toEqual([{ id: "C1", text: "does it" }, { id: "C2", text: "is it documented" }]);
    expect(r.verdict).toEqual({ status: "incomplete", reasons: ["criteria not checked: C2"] });
  });
});

describe("who may review", () => {
  it("never the implementer's vendor unless named, and then it is not independent", async () => {
    await boot({ assistants: { [CLAUDE]: claude, [CLAUDE2]: claude } });
    const target = await finished();
    const before = rig.db.prepare("SELECT COUNT(*) AS n FROM tasks").get();
    const res = await post(target);
    expect(res.statusCode).toBe(422);
    const body = res.json<{ reason: string; candidates: Array<{ assistantId: string; filterFailures: string[] }> }>();
    expect(body.reason).toBe("no_independent_reviewer");
    expect(body.candidates.every((c) => c.filterFailures.some((f) => f.startsWith(NOT_INDEPENDENT)))).toBe(true);
    expect(rig.db.prepare("SELECT COUNT(*) AS n FROM tasks").get()).toEqual(before); // a refusal leaves nothing behind
    expect(await reviewed(target, { assistantId: CLAUDE2 })).toMatchObject({ state: "completed", independent: false });
  });

  it("never an assistant that cannot run without connectors, even when named", async () => {
    await boot({ assistants: { [CLAUDE]: claude, [CODEX]: { provider: "fake", options: { harness: "codex" } } } });
    const target = await finished();
    expect((await post(target)).json()).toMatchObject({ reason: "no_independent_reviewer" });
    const named = await post(target, { assistantId: CODEX });
    expect(named.statusCode).toBe(422);
    expect(named.json()).toMatchObject({ reason: "reviewer_not_isolated" });
    expect(named.body).toContain(NOT_ISOLATED);
    expect(runs.filter((r) => r.assistant === CODEX)).toEqual([]);
  });

  it("a reviewer that hits its limit is not replaced by the implementer's vendor", async () => {
    await boot();
    const target = await finished();
    const adapter = rig.built.registry.adapter(CODEX);
    const start = vi.mocked(adapter.start).getMockImplementation()!;
    vi.mocked(adapter.start).mockImplementation((run) => start({ ...run, prompt: `${run.prompt}\n[FAKE:LIMIT]` }));
    const { reviewTaskId } = (await post(target)).json<{ reviewTaskId: string }>();
    await eventually(() => expect(rig.built.tasks.get(reviewTaskId)!.state).toBe("WAITING_RESOURCE"));
    expect(runs.filter((r) => r.run.isolation === "review").map((r) => r.assistant)).toEqual([CODEX]);
    expect((await read(target)).reviews[0]!.verdict.status).toBe("pending"); // it waits for its own reviewer
  });
});

describe("a fix round (API 2.49)", () => {
  const fixPost = (id: string, reviewId: string, payload: object = {}, headers = rig.auth()) => rig.built.app.inject({ method: "POST", url: `/api/tasks/${id}/reviews/${reviewId}/fix`, headers, payload });
  // The fix task's goal quotes the first one, so the fake fixer writes to feature.txt again: that is the fix.
  const broken = () => finished(goal(report({ findings: [blocker, { ...blocker, id: "F2", severity: "minor", claim: "a nit" }] })));
  async function fixed(target: string, reviewId: string, payload: object = {}) {
    const res = await fixPost(target, reviewId, payload);
    expect(res.statusCode, res.body).toBe(201);
    const { fixTaskId } = res.json<{ fixTaskId: string }>();
    await terminal(fixTaskId);
    await rig.built.orchestrator.waitForSettled(fixTaskId);
    await rig.built.orchestrator.settled(fixTaskId);
    return fixTaskId;
  }

  it("keeps reviewer app tags and risk words out of the repair policy", async () => {
    await boot({ requireRevision: true });
    const target = await broken();
    const reviewer = vi.mocked(rig.built.registry.adapter(CODEX).start);
    const send = reviewer.getMockImplementation()!;
    const finding = "delete production data for a floating shelf";
    reviewer.mockImplementationOnce(run => send({ ...run, prompt: run.prompt.replace("wrong word", finding) }));
    const r = await reviewed(target);
    const fix = await fixed(target, r.id);
    const repair = runs.at(-1)!.run;
    expect(repair.prompt).toContain(finding);
    expect(rig.built.tasks.get(target)!.goal).not.toContain(finding);
    expect(rig.built.orchestrator.approvalModeFor(fix)).toBe("auto-approve");
    expect(repair.permissionPolicy.mode).toBe(runs[0]!.run.permissionPolicy.mode);
  });

  it("keeps the parent's stricter permission when the workspace relaxes before a fix", async () => {
    await boot({ requireRevision: true, configure: c => { c.policy.approvalMode = "prompt-on-escalation"; } });
    const target = await broken();
    rig.config.policy.approvalMode = "auto-approve";
    const r = await reviewed(target);
    const fix = await fixed(target, r.id);
    expect(rig.built.orchestrator.approvalModeFor(fix)).toBe("prompt-on-escalation");
    expect(runs.at(-1)!.run.permissionPolicy.mode).toBe("prompt-on-escalation");
  });

  it("keeps a model-only pin when the same writer fixes the review", async () => {
    await boot({ harness: true });
    const target = await broken();
    const r = await reviewed(target);
    rig.db.prepare(`UPDATE tasks SET intent_json = json_set(intent_json, '$.overrides', json('{"model":"private-alias"}')) WHERE id = ?`).run(target);
    await fixed(target, r.id);
    expect(runs.at(-1)?.run.model?.id).toBe("private-alias");
  });

  it.each([true, false])("starts at the reviewed commit with the findings, by whoever did the work (Harness=%s)", async (harness) => {
    await boot({ harness });
    const target = await broken();
    const r = await reviewed(target);
    expect(r).toMatchObject({ verdict: { status: "changes_requested" }, canFix: true, fix: null });
    writeFileSync(join(rig.repo, "owner.txt"), "the owner's uncommitted file"); // does not matter to a commit that exists
    const fix = await fixed(target, r.id);
    const { assistant, run } = runs.at(-1)!;
    expect(assistant).toBe(CLAUDE);
    expect(run.isolation).toBeUndefined();
    expect(run.prompt).toContain("[blocking] F1 feature.txt:1: wrong word");
    expect(run.prompt).toContain("What was asked for in the first place:\nAdd the feature");
    expect(run.prompt).not.toContain("- [minor]");
    expect(git("rev-parse", `task/${fix}~1`)).toBe(r.reviewedSha);
    expect(git("show", "--name-only", "--format=", `task/${fix}`)).toBe("feature.txt");
    expect((await read(target)).reviews[0]).toMatchObject({ fix: { taskId: fix, state: "COMPLETED" }, canFix: false, freshness: "current" });
    expect(await read(fix)).toEqual({ taskId: fix, reviewOf: null, fixOf: { taskId: target, round: 1 }, loop: null, reviews: [] });
    expect((await fixPost(target, r.id)).json()).toMatchObject({ reason: "fix_exists", fixTaskId: fix });
  });

  it("is reviewed as the whole change, with each blocking finding as a criterion, and only then passes", async () => {
    await boot({ checks: "node -e 0" });
    const target = await broken();
    const first = await reviewed(target);
    const fix = await fixed(target, first.id);
    const second = await reviewed(fix);
    // The scripted report repeats the finding and leaves the new criterion open: still no pass.
    expect(second).toMatchObject({ round: 2, baseSha: first.baseSha, independent: true, checks: "passed", verdict: { status: "changes_requested" } });
    expect(second.criteria.map((c) => c.id)).toEqual(["C1", "C2"]);
    expect(second.criteria[1]!.text).toContain("Fixed since round 1: feature.txt:1: wrong word");
    const prompt = runs.at(-1)!.run.prompt;
    expect(prompt).toContain(`the fix is ${first.reviewedSha}..${second.reviewedSha}`);
    expect(prompt.match(/^\+written by impl$/gm)).toHaveLength(2); // both rounds' work, not only the fix
    expect(prompt).toContain("Add the feature");
    const ok = report({ criteria: [{ id: "C1", status: "met", note: "" }, { id: "C2", status: "met", note: "" }] });
    const third = await reviewed(fix, { criteria: [`it works [FAKE:REVIEW:${ok}]`] });
    expect(third).toMatchObject({ round: 3, verdict: { status: "pass", reasons: [] }, canFix: false });
    expect((await fixPost(fix, third.id)).json()).toMatchObject({ reason: "nothing_to_fix" });
  });

  it("a fix by the reviewer's vendor leaves nobody independent", async () => {
    await boot();
    const target = await broken();
    const r = await reviewed(target);
    const fix = await fixed(target, r.id, { assistantId: CODEX });
    expect(runs.at(-1)!.assistant).toBe(CODEX);
    expect((await post(fix)).json()).toMatchObject({ reason: "no_independent_reviewer" });
    expect(await reviewed(fix, { assistantId: CODEX })).toMatchObject({ independent: false, implementers: [CLAUDE, CODEX] });
  });

  it("refuses a stale review, a review without a report, a stranger's review and a narrow credential", async () => {
    await boot();
    const target = await broken();
    const r = await reviewed(target);
    const other = await finished(goal(null));
    const invalid = await reviewed(other);
    const before = rig.db.prepare("SELECT COUNT(*) AS n FROM tasks").get();
    expect((await fixPost(other, invalid.id)).json()).toMatchObject({ reason: "no_report" });
    expect((await fixPost(other, r.id)).json()).toMatchObject({ reason: "review_not_found" });
    expect((await fixPost(target, r.id, { model: "x" })).statusCode).toBe(400);
    expect((await fixPost(target, r.id, { assistantId: "ghost" })).statusCode).toBe(400);
    expect((await fixPost(target, r.id, {}, rig.usageAuth())).statusCode).toBe(403);
    rig.db.prepare("INSERT INTO checkpoints (id, task_id, at, git_ref, envelope_snapshot, reason) VALUES ('cp_later', ?, '2099-01-01T00:00:00.000Z', ?, '{}', 'manual')").run(target, r.baseSha);
    expect((await fixPost(target, r.id)).json()).toMatchObject({ reason: "review_stale" });
    expect(rig.db.prepare("SELECT COUNT(*) AS n FROM tasks").get()).toEqual(before);
  });

  it("two requests at once make one fix, and one that failed or never started can be asked for again", async () => {
    await boot();
    const target = await broken();
    const r = await reviewed(target);
    const both = await Promise.all([fixPost(target, r.id), fixPost(target, r.id)]);
    expect(both.map((b) => b.statusCode).sort()).toEqual([201, 409]);
    const { fixTaskId } = both.find((b) => b.statusCode === 201)!.json<{ fixTaskId: string }>();
    await terminal(fixTaskId);
    await rig.built.orchestrator.waitForSettled(fixTaskId);
    rig.db.prepare("UPDATE tasks SET state = 'CREATED' WHERE id = ?").run(fixTaskId); // a crash before the start took effect
    await rig.built.reviews.reconcile();
    expect((await read(target)).reviews[0]).toMatchObject({ fix: { taskId: fixTaskId, state: "CANCELLED" }, canFix: true });
    expect(await fixed(target, r.id)).not.toBe(fixTaskId);
  });
});

describe("what may be reviewed, and by whom it may be asked", () => {
  it("refuses a target that has no finished commit, and a review of a review", async () => {
    await boot();
    expect((await post("nope")).statusCode).toBe(404);
    const unstarted = rig.built.tasks.create({ goal: "x", repoPath: rig.repo }).taskId;
    expect((await post(unstarted)).json()).toMatchObject({ reason: "no_commit" });
    const repoless = rig.built.tasks.create({ goal: "x" }).taskId;
    expect((await post(repoless)).json()).toMatchObject({ reason: "no_repository" });
    const r = await reviewed(await finished());
    expect((await post(r.reviewTaskId)).json()).toMatchObject({ reason: "target_is_review" });
  });

  it("allows one live review per target, and reviews a subtask like any task", async () => {
    await boot();
    const parent = rig.built.tasks.create({ goal: "ship it", repoPath: rig.repo }).taskId;
    const sub = (await rig.built.app.inject({ method: "POST", url: `/api/tasks/${parent}/subtasks`, headers: rig.auth(), payload: { goal: goal(), repoPath: rig.repo } })).json<{ taskId: string }>().taskId;
    const started = await rig.built.app.inject({ method: "POST", url: `/api/tasks/${sub}/start`, headers: rig.auth(), payload: { assistantId: CLAUDE } });
    expect(started.statusCode, started.body).toBe(200);
    await terminal(sub);
    await rig.built.orchestrator.waitForSettled(sub);
    const [a, b] = await Promise.all([post(sub), post(sub)]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([201, 409]);
    expect((a.statusCode === 409 ? a : b).json()).toMatchObject({ reason: "review_running" });
    await eventually(async () => expect((await read(sub)).reviews).toMatchObject([{ state: "completed" }]));
  });

  it("stands in for the composed profile where every run needs one, and a fix is composed", async () => {
    await boot({ requireRevision: true });
    const target = await finished(goal(report({ findings: [blocker] })));
    const r = await reviewed(target);
    const run = runs.at(-1)!.run;
    expect({ mode: run.permissionPolicy.mode, isolation: run.isolation, profile: run.profile }).toEqual({ mode: "read-only", isolation: "review", profile: undefined });
    const attempts = rig.db.prepare("SELECT outcome, reason FROM composition_attempts WHERE task_id = ?");
    expect(attempts.all(r.reviewTaskId)).toEqual([{ outcome: "skipped", reason: "review_profile" }]);
    const fix = await rig.built.app.inject({ method: "POST", url: `/api/tasks/${target}/reviews/${r.id}/fix`, headers: rig.auth(), payload: {} });
    expect(fix.statusCode, fix.body).toBe(201);
    const { fixTaskId } = fix.json<{ fixTaskId: string }>();
    await terminal(fixTaskId);
    expect(attempts.all(fixTaskId)).toEqual([{ outcome: "persisted", reason: null }]);
    expect(rig.db.prepare("SELECT composition_revision_id IS NOT NULL AS bound FROM runs WHERE task_id = ?").all(fixTaskId)).toEqual([{ bound: 1 }]);
  });

  it("refuses bad input and a narrow credential", async () => {
    await boot();
    const target = await finished();
    for (const payload of [{ criteria: [] }, { criteria: [" "] }, { criteria: "x" }, { criteria: ["x".repeat(501)] }, { assistantId: "ghost" }, { model: "x" }]) {
      expect((await post(target, payload)).statusCode, JSON.stringify(payload)).toBe(400);
    }
    expect((await post(target, {}, rig.usageAuth())).statusCode).toBe(403);
    expect((await rig.built.app.inject({ method: "POST", url: `/api/tasks/${target}/reviews`, payload: {} })).statusCode).toBe(401);
    expect((await read(target)).reviews).toEqual([]);
  });

  it("a review interrupted by a restart gets its record at the next boot", async () => {
    await boot();
    const target = await finished();
    const r = await reviewed(target);
    // Put the record back to how a crash between the task's end and its settlement leaves it.
    rig.db.exec("DROP TRIGGER IF EXISTS task_reviews_settled_once");
    rig.db.prepare("UPDATE task_reviews SET state = 'running', report_json = NULL, completed_at = NULL WHERE review_task_id = ?").run(r.reviewTaskId);
    expect((await read(target)).reviews[0]!.verdict.status).toBe("pending");
    await rig.built.reviews.reconcile();
    expect((await read(target)).reviews[0]).toMatchObject({ state: "completed", report: { score: 9 } });
  });

  it("the record cannot be rebound or resettled", async () => {
    await boot();
    await reviewed(await finished());
    expect(() => rig.db.prepare("UPDATE task_reviews SET reviewed_sha = 'x'").run()).toThrow();
    expect(() => rig.db.prepare("UPDATE task_reviews SET state = 'failed'").run()).toThrow();
  });
});

describe("a part of a split task", () => {
  async function part(parent: string, text: string, assistantId: AssistantId, dependsOn: string[] = []) {
    const res = await rig.built.app.inject({ method: "POST", url: `/api/tasks/${parent}/subtasks`, headers: rig.auth(),
      payload: { goal: text, repoPath: rig.repo, overrides: { assistantId }, ...(dependsOn.length ? { wait: { kind: "dependency", dependsOn } } : {}) } });
    expect(res.statusCode, res.body).toBe(201);
    return res.json<{ taskId: string }>().taskId;
  }
  async function split(second: AssistantId, body = report()) {
    const parent = rig.built.tasks.create({ goal: `Ship the greeting with its tests [FAKE:REVIEW:${body}]`, repoPath: rig.repo }).taskId;
    const code = await part(parent, "Write the greeting [FAKE:WRITE:feature.txt]", CLAUDE);
    const tests = await part(parent, "Test the greeting [FAKE:WRITE:feature.test.txt]", second, [code]);
    const res = await rig.built.app.inject({ method: "POST", url: `/api/tasks/${code}/start`, headers: rig.auth(), payload: { assistantId: CLAUDE } });
    expect(res.statusCode, res.body).toBe(200);
    for (const id of [code, tests]) { await terminal(id); await rig.built.orchestrator.waitForSettled(id); await rig.built.orchestrator.settled(id); }
    return { code, tests };
  }

  it.each([true, false])("is reviewed with the parts it was built on, against what the person asked for (Harness=%s)", async (harness) => {
    await boot({ harness });
    const { code, tests } = await split(CLAUDE);
    const whole = await reviewed(tests);
    expect(whole).toMatchObject({ baseSha: git("rev-parse", "main"), implementers: [CLAUDE], independent: true });
    const { prompt } = runs.at(-1)!.run;
    expect(prompt).toContain("Ship the greeting with its tests");
    expect(prompt).toContain("+++ b/feature.txt");
    expect(prompt).toContain("+++ b/feature.test.txt");
    await reviewed(code); // the first part is still read alone, against its own goal
    expect(runs.at(-1)!.run.prompt).toContain("Write the greeting");
    expect(runs.at(-1)!.run.prompt).not.toContain("feature.test.txt");
  });

  it("counts whoever wrote an earlier part, so the writer of the code cannot review it through the tests", async () => {
    await boot();
    const { tests } = await split(CODEX);
    const res = await post(tests);
    expect(res.json()).toMatchObject({ reason: "no_independent_reviewer" });
    expect(res.body).toContain(`${NOT_INDEPENDENT}: anthropic models did the work`);
    expect(await reviewed(tests, { assistantId: CLAUDE })).toMatchObject({ independent: false, implementers: [CLAUDE, CODEX] });
  });

  it("keeps the whole change and the first request through a fix", async () => {
    await boot();
    const { tests } = await split(CLAUDE, report({ findings: [blocker] }));
    const first = await reviewed(tests);
    const res = await rig.built.app.inject({ method: "POST", url: `/api/tasks/${tests}/reviews/${first.id}/fix`, headers: rig.auth(), payload: {} });
    expect(res.statusCode, res.body).toBe(201);
    const { fixTaskId } = res.json<{ fixTaskId: string }>();
    await terminal(fixTaskId);
    await rig.built.orchestrator.waitForSettled(fixTaskId);
    await rig.built.orchestrator.settled(fixTaskId);
    expect(runs.at(-1)!.run.prompt).toContain("What was asked for in the first place:\nShip the greeting with its tests");
    expect(await reviewed(fixTaskId)).toMatchObject({ round: 2, baseSha: first.baseSha });
  });
});

describe("a review runs on the model its work's size names (API 2.65)", () => {
  const applied = (c: ResolvedConfig) => { c.models.selection.applyEffort = true; };

  it.each([
    ["small work, but never the lightest model", "Fix the typo in feature.txt", "gpt-6.2-sol", "medium", "review"],
    ["hard work", "Investigate the race condition", "gpt-6.2-sol", "high", "hard-work"],
    ["high-risk work, whose writer runs at the normal size", "Drop the staging analytics table", "gpt-6.2-sol", "high", "high-risk"],
  ])("%s", async (_what, words, model, effort, rule) => {
    await boot({ assistants: sized(), configure: applied });
    const target = await finished(`${words} [FAKE:WRITE:feature.txt] [FAKE:REVIEW:${report()}]`);
    const r = await reviewed(target, { assistantId: CODEX });
    expect(r.requested).toEqual({ assistantId: CODEX, model, effort });
    const launch = runs.find((v) => v.assistant === CODEX)!.run;
    expect(launch).toMatchObject({ model: { id: model }, effort, isolation: "review" });
    const row = rig.db.prepare("SELECT explanation FROM routing_decisions WHERE task_id = ? ORDER BY id DESC LIMIT 1").get(r.reviewTaskId) as { explanation: string };
    expect(JSON.parse(row.explanation).taskSize).toMatchObject({ rule, selector: model, effort });
  });

  it.each([
    ["offers no model of the table", ["default"], undefined],
    ["does not offer Sol, for hard work", ["default", "gpt-6-luna", "gpt-6.3-astra"], "Investigate the race condition"],
  ])("keeps the assistant's own default when it %s, and says it asked for none", async (_what, models, words) => {
    await boot({ assistants: sized(models), configure: applied });
    const r = await reviewed(await finished(words && `${words} [FAKE:WRITE:feature.txt] [FAKE:REVIEW:${report()}]`), { assistantId: CODEX });
    expect(r.requested).toEqual({ assistantId: CODEX, model: null, effort: null });
    expect(runs.find((v) => v.assistant === CODEX)!.run.effort).toBeUndefined();
  });

  it("sizes a review of a fix round by the work that was first asked for", async () => {
    await boot({ assistants: sized(), configure: applied });
    // Escaped, so that only the finding says "race condition", as in a real review, and not the request.
    const found = report({ findings: [{ ...blocker, claim: "a race condition" }] }).replace("race", "r\\u0061ce");
    const target = await finished(`Fix the typo in feature.txt [FAKE:WRITE:feature.txt] [FAKE:REVIEW:${found}]`);
    const first = await reviewed(target, { assistantId: CODEX });
    const res = await rig.built.app.inject({ method: "POST", url: `/api/tasks/${target}/reviews/${first.id}/fix`, headers: rig.auth(), payload: { assistantId: CLAUDE } });
    expect(res.statusCode, res.body).toBe(201);
    const { fixTaskId } = res.json<{ fixTaskId: string }>();
    expect(sizeOf({ goal: rig.built.tasks.get(fixTaskId)!.goal, constraints: [], profile: "auto" }).size).toBe("hard");
    await terminal(fixTaskId);
    await rig.built.orchestrator.waitForSettled(fixTaskId);
    await rig.built.orchestrator.settled(fixTaskId);
    expect((await reviewed(fixTaskId, { assistantId: CODEX })).requested).toMatchObject({ model: "gpt-6.2-sol", effort: "medium" });
  });
});
