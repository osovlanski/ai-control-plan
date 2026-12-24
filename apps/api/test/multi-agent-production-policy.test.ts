/**
 * Plan, team, review loop and fix together, under the policy production documents: workspace admission on,
 * `composer.requireRevision`, no ambient or partial profile, `prompt-on-escalation`. Fake assistants.
 * Also: every run is composed from the commit its worktree starts at.
 */
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AssistantId, ReviewLoop, RunSpec, TaskReviews } from "@agent-plane/core";
import { readAdmission, recordAdmission } from "../src/db/workspace-admission.js";
import { bootRig, type Rig } from "./helpers/composer-cockpit.js";

const WORKER = "impl" as AssistantId, REVIEWER = "reviewer" as AssistantId;
let rig: Rig, reports: object[], runs: Array<{ assistant: string; run: RunSpec }>, ops = 0;
vi.setConfig({ testTimeout: 60_000 });
function move(action: "close" | "settle" | "reopen") {
  recordAdmission(rig.db, { workspace: rig.config.workspace, operation: `op-${++ops}`, actor: "operator", reason: "fixture", action, expected: readAdmission(rig.db, rig.config.workspace) });
}
async function boot(configure?: (c: Rig["config"]) => void) {
  rig = await bootRig({
    guarded: true, enabled: true, requireRevision: true,
    assistants: { [WORKER]: { provider: "fake", options: { harness: "claude-code", reviewIsolation: true } }, [REVIEWER]: { provider: "fake", options: { harness: "codex", reviewIsolation: true } } },
    configure: (c) => { c.composer.policy.permitAmbient = false; c.composer.policy.permitPartial = false; c.policy.approvalMode = "prompt-on-escalation"; configure?.(c); },
  });
  recordAdmission(rig.db, { workspace: rig.config.workspace, operation: `op-${++ops}`, actor: "operator", reason: "fixture", action: "initialize", prior: "open", expected: null });
  move("reopen");
  git("config", "user.name", "Test"); git("config", "user.email", "test@example.invalid");
  writeFileSync(join(rig.repo, "package.json"), JSON.stringify({ name: "x", packageManager: "npm@10.0.0", scripts: { test: "node -e 0" }, devDependencies: { typescript: "^5.9.0" } }));
  writeFileSync(join(rig.repo, ".gitignore"), ".npm/\n");
  git("add", "."); git("commit", "-qm", "scripts");
  runs = []; reports = [];
  for (const id of [WORKER, REVIEWER]) {
    const adapter = rig.built.registry.adapter(id), start = adapter.start.bind(adapter);
    vi.spyOn(adapter, "start").mockImplementation((run) => {
      runs.push({ assistant: id, run });
      const isReview = run.prompt.includes("review-report");
      const rep = isReview && reports.length ? `\n[FAKE:REVIEW:${JSON.stringify(reports.shift())}]` : "";
      return start({ ...run, prompt: `${run.prompt}${rep}` });
    });
  }
}
afterEach(async () => { await rig.built.reviewLoops.close(); await rig.built.orchestrator.shutdown(); await rig.close(); vi.restoreAllMocks(); });
const git = (...a: string[]) => execFileSync("git", ["-C", rig.repo, ...a], { stdio: "pipe" }).toString().trim();
const finding = (id: string) => ({ id, severity: "blocking", file: "feature.txt", line: 1, claim: `${id} is wrong`, failureScenario: "it reads wrong", evidence: "reasoned" });
const report = (b: string[], criteria = 1) => ({ schema: "review-report/1", summary: "Read it.", findings: b.map(finding), coverage: ["feature.txt"], limitations: [], score: 9, criteria: Array.from({ length: criteria }, (_, i) => ({ id: `C${i + 1}`, status: "met", note: "" })) });
const post = (url: string, payload: object = {}) => rig.built.app.inject({ method: "POST", url, headers: rig.auth(), payload });
const make = async (b: object) => { const r = await post("/api/tasks", b); expect(r.statusCode, r.body).toBeLessThan(300); const j = r.json(); return (j.taskId ?? j.id) as string; };
const get = async (url: string) => (await rig.built.app.inject({ method: "GET", url, headers: rig.auth() })).json();
const read = async (id: string) => (await get(`/api/tasks/${id}/reviews`)) as TaskReviews;
const runRows = (id: string) => rig.db.prepare("SELECT composition_revision_id FROM runs WHERE task_id=? ORDER BY started_at,rowid").all(id) as Array<{ composition_revision_id: string }>;
const spec = (rev: string) => rig.db.prepare("SELECT * FROM agent_specs WHERE composition_revision_id=?").get(rev) as Record<string, unknown>;
const signals = (rev: string) => [...JSON.stringify([spec(rev), rig.db.prepare("SELECT * FROM composition_decisions WHERE composition_revision_id=?").all(rev)]).matchAll(/domains [^"\\]*?repository signals at [0-9a-f]{40}/g)].map((m) => m[0]);
const ended = (id: string) => vi.waitFor(async () => { const l = (await read(id)).loop; expect(l?.state).not.toBe("running"); return l!; }, { timeout: 40_000, interval: 50 });
async function finished(goal = "Add the feature [FAKE:WRITE:feature.txt]") {
  const id = (await make({ goal, repoPath: rig.repo }));
  const s = await post(`/api/tasks/${id}/start`, { assistantId: WORKER }); expect(s.statusCode, s.body).toBe(200);
  await vi.waitFor(() => expect(rig.built.tasks.get(id)!.state).toBe("COMPLETED"), { timeout: 20_000 });
  await rig.built.orchestrator.settled(id);
  return id;
}
const loop = async (id: string) => { const r = await post(`/api/tasks/${id}/review-loop`); expect(r.statusCode, r.body).toBe(201); return r.json<ReviewLoop>(); };

const evidence = (taskId: string) => signals(runRows(taskId)[0]!.composition_revision_id);

describe("multi-agent work under the production policy", () => {
  it("runs an approved plan through review, fix and re-review, each composed where it starts", async () => {
    await boot();
    const id = await make({ goal: "Implement the helper, add tests, review the diff", constraints: ["Write [FAKE:WRITE:feature.txt]"], repoPath: rig.repo });
    const plan = await get(`/api/tasks/${id}/plan`);
    const res = await post(`/api/tasks/${id}/plan`, { planDigest: plan.planDigest, reviewLoop: true });
    expect(res.statusCode, res.body).toBe(201);
    const parts = res.json().parts as Array<{ taskId: string }>;
    reports = [report(["F1"], 2), report([], 3)];
    expect((await post(`/api/tasks/${parts[0]!.taskId}/start`)).statusCode).toBe(200);
    const done = await ended(parts.at(-1)!.taskId);
    expect(done).toMatchObject({ state: "passed", rounds: 2 });
    expect(runs.map((r) => r.assistant)).toEqual([WORKER, WORKER, REVIEWER, WORKER, REVIEWER]);
    const head = git("rev-parse", "HEAD");
    for (const taskId of [parts[1]!.taskId, done.tipTaskId]) {
      const base = rig.built.tasks.get(taskId)!.base_ref!;
      expect(base).not.toBe(head);
      expect(evidence(taskId)).toEqual([expect.stringContaining(base)]);
    }
    expect(evidence(parts[0]!.taskId)).toEqual([expect.stringContaining(head)]);
  });

  it("composes a fix from the reviewed commit when the owner's branch has moved on", async () => {
    await boot();
    const id = await finished();
    // TypeScript is gone from HEAD, and still there at the reviewed commit.
    git("rm", "-q", "tsconfig.json");
    writeFileSync(join(rig.repo, "package.json"), JSON.stringify({ name: "x", packageManager: "npm@10.0.0", scripts: { test: "node -e 0" } }));
    git("add", "."); git("commit", "-qm", "drop ts");
    reports = [report(["F1"]), report([], 2)];
    await loop(id);
    const { state, tipTaskId } = await ended(id);
    expect(state).toBe("passed");
    expect(evidence(tipTaskId)).toEqual([expect.stringContaining(rig.built.tasks.get(tipTaskId)!.base_ref!)]);
    expect(JSON.stringify(spec(runRows(tipTaskId)[0]!.composition_revision_id))).toContain("claude-skills:ts-review");
  });

  it("refuses a start whose profile was composed at another commit than the work starts at", async () => {
    await boot();
    const id = await finished();
    reports = [report(["F1"])];
    vi.spyOn(rig.built.orchestrator, "plannedBase").mockResolvedValue(undefined); // composed from HEAD, as before the fix
    await loop(id);
    const done = await ended(id);
    expect(done).toMatchObject({ state: "stopped", reason: "refused", detail: expect.stringContaining("was composed at") as unknown });
    expect(runs).toHaveLength(2);
  });
});
