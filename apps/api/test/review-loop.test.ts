/**
 * The review loop (API 2.52) over HTTP, with fake assistants. The reviewer's report for each round is queued by
 * the test and handed over in its prompt, so one approval can meet a different verdict every round.
 */
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AssistantId, ReviewLoop, RunSpec, TaskReviews } from "@agent-plane/core";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ReviewLoopDeps } from "../src/modules/review-loop.js";
import type { TaskTicket } from "../src/modules/task-admission.js";
import { readAdmission, recordAdmission } from "../src/db/workspace-admission.js";
import { bootRig, type Rig } from "./helpers/composer-cockpit.js";

const WORKER = "impl" as AssistantId, REVIEWER = "reviewer" as AssistantId;
let rig: Rig;
let runs: Array<{ assistant: string; run: RunSpec }>;
let reports: object[];
/** Added once to the prompt of the worker's next runs, in order. */
let work: string[];
/** The reviewer's runs wait for this before they do anything. */
let hold: Promise<void> | undefined;
let ticket: TaskTicket;
vi.setConfig({ testTimeout: 60_000 });

async function boot(harness = true, requireRevision = false, guarded = false, approvalMode?: Rig["config"]["policy"]["approvalMode"]) {
  rig = await bootRig({
    guarded,
    enabled: requireRevision, requireRevision,
    assistants: { [WORKER]: { provider: "fake", options: { harness: "claude-code", reviewIsolation: true } }, [REVIEWER]: { provider: "fake", options: { harness: "codex", reviewIsolation: true } } },
    configure: (c) => {
      c.execution.harnessModes.single = harness;
      if (approvalMode) c.policy.approvalMode = approvalMode;
      // As in production: the rig's own default would let the reviewer's partial profile (Codex) through.
      if (requireRevision) c.composer.policy.permitAmbient = false;
    },
  });
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  writeFileSync(join(rig.repo, "package.json"), JSON.stringify({ name: "x", packageManager: "npm@10.0.0", scripts: { test: "node -e 0" } }));
  writeFileSync(join(rig.repo, ".gitignore"), ".npm/\n");
  git("add", ".");
  git("commit", "-qm", "scripts");
  ticket = null;
  if (guarded) {
    admit("initialize");
    admit("reopen");
    const { epoch, generation } = readAdmission(rig.db, rig.config.workspace);
    ticket = { epoch, generation };
  }
  runs = [];
  reports = [];
  work = [];
  hold = undefined;
  for (const id of [WORKER, REVIEWER]) {
    const adapter = rig.built.registry.adapter(id);
    const start = adapter.start.bind(adapter);
    vi.spyOn(adapter, "start").mockImplementation(async (run) => {
      runs.push({ assistant: id, run });
      if (id === REVIEWER) await hold;
      if (id === WORKER) return start({ ...run, prompt: `${run.prompt}${work.shift() ?? ""}` });
      return start(reports.length ? { ...run, prompt: `${run.prompt}\n[FAKE:REVIEW:${JSON.stringify(reports.shift())}]` } : run);
    });
  }
}
afterEach(async () => {
  await rig.built.reviewLoops.close();
  await rig.built.orchestrator.shutdown();
  await rig.close();
  vi.restoreAllMocks();
});

let moves = 0;
function admit(action: "initialize" | "close" | "settle" | "reopen") {
  const base = { workspace: rig.config.workspace, operation: `op-${++moves}`, actor: "operator", reason: "test" };
  recordAdmission(rig.db, (action === "initialize" ? { ...base, action, prior: "open", expected: null } : { ...base, action, expected: readAdmission(rig.db, rig.config.workspace) }) as Parameters<typeof recordAdmission>[1]);
}
const git = (...args: string[]) => execFileSync("git", ["-C", rig.repo, ...args], { stdio: "pipe" }).toString().trim();
const finding = (id: string) => ({ id, severity: "blocking", file: "feature.txt", line: 1, claim: `${id} is wrong`, failureScenario: "it reads wrong", evidence: "reasoned" });
/** Answers `criteria` criteria as met, with these blocking findings. */
const report = (blocking: string[], criteria = 1) => ({
  schema: "review-report/1", summary: "Read it.", findings: blocking.map(finding), coverage: ["feature.txt"], limitations: [], score: 9,
  criteria: Array.from({ length: criteria }, (_, i) => ({ id: `C${i + 1}`, status: "met", note: "" })),
});
const post = (url: string, payload?: object, headers = rig.auth()) => rig.built.app.inject({ method: "POST", url, headers, ...(payload ? { payload } : {}) });
const read = async (id: string) => (await rig.built.app.inject({ method: "GET", url: `/api/tasks/${id}/reviews`, headers: rig.auth() })).json<TaskReviews>();
const create = (extra = "") => rig.db.transaction(() => rig.built.tasks.create({ goal: `Add the feature [FAKE:WRITE:feature.txt] ${extra}`, repoPath: rig.repo }, ticket).taskId)();
const start = async (id: string) => expect((await post(`/api/tasks/${id}/start`, { assistantId: WORKER })).statusCode).toBe(200);
async function finished() {
  const id = create();
  await start(id);
  await vi.waitFor(() => expect(rig.built.tasks.get(id)!.state).toBe("COMPLETED"), { timeout: 20_000 });
  await rig.built.orchestrator.settled(id);
  return id;
}
async function loop(id: string, payload: object = {}) {
  const res = await post(`/api/tasks/${id}/review-loop`, payload);
  expect(res.statusCode, res.body).toBe(201);
  return res.json<ReviewLoop>();
}
const ended = (id: string) => vi.waitFor(async () => {
  const { loop: l } = await read(id);
  expect(l?.state).not.toBe("running");
  return l!;
}, { timeout: 40_000, interval: 50 });

describe("a review loop", () => {
  it("reviews, fixes and reviews again on one approval, until the plane's verdict is a pass", async () => {
    await boot();
    const id = await finished();
    reports = [report(["F1", "F2"]), report(["F1"], 3), report([], 4)];
    expect(await loop(id)).toMatchObject({ taskId: id, tipTaskId: id, state: "running", rounds: 0, maxRounds: 3 });
    const done = await ended(id);
    expect(done).toMatchObject({ state: "passed", reason: null, rounds: 3 });
    expect(runs.map((r) => r.assistant)).toEqual([WORKER, REVIEWER, WORKER, REVIEWER, WORKER, REVIEWER]);
    expect((await read(done.tipTaskId)).reviews[0]).toMatchObject({ round: 3, verdict: { status: "pass" }, independent: true });
    expect((await read(done.tipTaskId)).loop).toEqual(done); // the same loop from either end of the chain
    expect(done.tokens).toEqual({ used: 5 * 1650, limit: 150_000 });
    expect(await post(`/api/tasks/${id}/review-loop`, {}).then((r) => r.json<{ reason: string }>().reason)).toBe("already_passed");
  });

  it("runs to a pass where every run needs a composed profile", async () => {
    await boot(true, true);
    const id = await finished();
    reports = [report(["F1"]), report([], 2)];
    await loop(id);
    const done = await ended(id);
    expect(done).toMatchObject({ state: "passed", rounds: 2 });
    expect(rig.db.prepare("SELECT outcome, reason FROM composition_attempts WHERE task_id = ?").all(done.tipTaskId)).toEqual([{ outcome: "persisted", reason: null }]);
  });

  it("may be asked for before the work has ended", async () => {
    await boot();
    const id = create();
    reports = [report([])];
    await loop(id);
    await rig.built.reviewLoops.idle();
    expect((await read(id)).reviews).toEqual([]);
    await start(id);
    expect(await ended(id)).toMatchObject({ state: "passed", rounds: 1 });
  });

  it("stops at its round limit, and starts no fix that nobody would review", async () => {
    await boot();
    const id = await finished();
    reports = [report(["F1", "F2", "F3"]), report(["F1"], 4)];
    await loop(id, { maxRounds: 2 });
    expect(await ended(id)).toMatchObject({ state: "stopped", reason: "max_rounds", rounds: 2 });
    expect(runs).toHaveLength(4);
  });

  it("stops early when a fix left as many blocking findings", async () => {
    await boot();
    const id = await finished();
    reports = [report(["F1"]), report(["F9"], 2)];
    await loop(id);
    expect(await ended(id)).toMatchObject({ state: "stopped", reason: "no_progress", rounds: 2 });
  });

  it("starts nothing past its token limit", async () => {
    await boot();
    const id = await finished();
    reports = [report(["F1"])];
    await loop(id, { maxTokens: 1_000 });
    expect(await ended(id)).toMatchObject({ state: "stopped", reason: "budget", rounds: 1, tokens: { used: 1_650, limit: 1_000 } });
  });

  it("stops when a review is not usable, and when the work itself was cancelled", async () => {
    await boot();
    const id = await finished();
    await loop(id); // no report queued: the reviewer answers with prose
    expect(await ended(id)).toMatchObject({ state: "stopped", reason: "review_unusable", rounds: 1 });
    const cancelled = create("[FAKE:APPROVAL]");
    await loop(cancelled);
    await start(cancelled);
    expect((await post(`/api/tasks/${cancelled}/cancel`)).statusCode).toBeLessThan(300);
    expect(await ended(cancelled)).toMatchObject({ state: "stopped", reason: "work_failed", rounds: 0 });
  });

  it("goes on from a review a person already asked for", async () => {
    await boot();
    const id = await finished();
    reports = [report(["F1"]), report([], 2)];
    await post(`/api/tasks/${id}/reviews`, {});
    await loop(id);
    expect(await ended(id)).toMatchObject({ state: "passed" });
    expect(runs).toHaveLength(4);
  });

  it("starts nothing after a person stops it, and can be asked for again", async () => {
    await boot();
    const id = await finished();
    reports = [report(["F1"]), report([], 2)];
    let release = () => {};
    hold = new Promise((resolve) => { release = resolve; }); // the review cannot end before the person stops the loop
    await loop(id);
    await vi.waitFor(() => expect(runs).toHaveLength(2), { timeout: 20_000 });
    expect((await post(`/api/tasks/${id}/review-loop/stop`)).json()).toMatchObject({ state: "stopped", reason: "person" });
    release();
    await vi.waitFor(async () => expect((await read(id)).reviews[0]!.state).toBe("completed"), { timeout: 20_000 });
    await rig.built.reviewLoops.idle();
    expect(runs).toHaveLength(2);
    expect((await post(`/api/tasks/${id}/review-loop/stop`)).json()).toMatchObject({ reason: "no_loop" });
    await loop(id);
    expect(await ended(id)).toMatchObject({ state: "passed", rounds: 1 });
  });

  it("waits while only a cooldown stands in the reviewer's way", async () => {
    await boot();
    const id = await finished();
    rig.built.cooldowns.penalize(REVIEWER, "limit", "limit", new Date(Date.now() + 3_600_000).toISOString());
    await loop(id);
    await rig.built.reviewLoops.idle();
    expect((await read(id)).loop).toMatchObject({ state: "running", rounds: 0, detail: expect.stringContaining("no assistant of another model vendor") as unknown });
    rig.built.cooldowns.clear(REVIEWER);
    reports = [report([])];
    rig.built.reviewLoops.start(); // the retry a timer makes
    expect(await ended(id)).toMatchObject({ state: "passed", detail: null });
  });

  it("takes a step again whose start a crash prevented", async () => {
    await boot();
    const id = await finished();
    reports = [report(["F1"]), report([], 2)];
    // The process dies between writing the fix and starting it: the first fix is written, and nothing starts it.
    const deps = (rig.built.reviewLoops as unknown as { d: ReviewLoopDeps }).d;
    const { launch } = deps;
    let lost = "";
    deps.launch = async (taskId, ...rest) => {
      if (runs.length < 2) return launch(taskId, ...rest);
      lost = taskId;
      return { ok: true };
    };
    await loop(id);
    await vi.waitFor(() => expect(lost).not.toBe(""), { timeout: 20_000 });
    await rig.built.reviewLoops.idle();
    deps.launch = launch;
    await rig.built.reviews.reconcile((taskId) => rig.built.reviewLoops.forget(taskId));
    rig.built.reviewLoops.start();
    const done = await ended(id);
    expect(done).toMatchObject({ state: "passed", rounds: 2 });
    expect(done.tipTaskId).not.toBe(lost);
    expect(rig.built.tasks.get(lost)!.state).toBe("CANCELLED");
  });

  /** The fixes that exist, whatever became of them. */
  const fixes = () => rig.db.prepare("SELECT t.id, t.state FROM task_review_fixes f JOIN tasks t ON t.id = f.fix_task_id ORDER BY f.rowid").all() as Array<{ id: string; state: string }>;
  const retry = async () => { rig.built.reviewLoops.start(); await rig.built.reviewLoops.idle(); }; // what the timer does
  const waits = (detail: string) => vi.waitFor(async () => {
    const { loop: l } = await read((rig.db.prepare("SELECT task_id FROM review_loops").get() as { task_id: string }).task_id);
    expect(l).toMatchObject({ state: "running", reason: null, detail: expect.stringContaining(detail) as unknown });
    return l!;
  }, { timeout: 20_000, interval: 50 });

  it("says that a fix waits for an approval, and goes on when it is answered", async () => {
    await boot(true, false, false, "prompt-on-escalation");
    const id = await finished();
    reports = [report(["F1"]), report([], 2)];
    work = ["[FAKE:APPROVAL]"];
    await loop(id);
    const { detail, tipTaskId } = await waits("Waiting for your approval");
    expect(detail).toContain(tipTaskId);
    const { requestId } = rig.db.prepare("SELECT provider_request_id AS requestId FROM approvals WHERE state = 'pending'").get() as { requestId: string };
    expect((await post(`/api/tasks/${tipTaskId}/input`, { kind: "approval", requestId, approved: true })).statusCode).toBe(200);
    expect(await ended(id)).toMatchObject({ state: "passed", detail: null, rounds: 2 });
  });

  it("says that a fix waits for its quota, or for a person", async () => {
    await boot();
    const id = await finished();
    reports = [report(["F1"])];
    work = ["[FAKE:LIMIT]"];
    await loop(id);
    const { tipTaskId } = await waits("at its limit");
    // What a crash in the middle of a run leaves after the next boot.
    rig.db.prepare("UPDATE tasks SET state = 'WAITING_INPUT', pause_kind = 'harness_error' WHERE id = ?").run(tipTaskId);
    expect((await waits("Stopped on an error, waiting for you")).detail).toContain(`open ${tipTaskId} to continue or cancel it`);
    rig.db.prepare("UPDATE tasks SET state = 'RUNNING', pause_kind = NULL WHERE id = ?").run(tipTaskId);
    expect((await read(id)).loop!.detail).toBeNull();
    rig.db.prepare("UPDATE tasks SET state = 'CANCELLED' WHERE id = ?").run(tipTaskId);
  });

  it("waits for a Cockpit that does not answer, and then starts the same fix", async () => {
    await boot(true, true);
    const id = await finished();
    reports = [report(["F1"]), report([], 2)];
    const down = vi.spyOn(rig.built.orchestrator, "recompose").mockResolvedValue({ kind: "blocked", reason: "unreachable", pauseKind: "intervention_required" });
    await loop(id);
    await waits("Cockpit");
    await retry();
    await retry();
    expect(down).toHaveBeenCalledTimes(3);
    expect(fixes()).toEqual([{ id: expect.any(String) as unknown, state: "CREATED" }]);
    expect((await read(id)).loop).toMatchObject({ state: "running", rounds: 1 });
    down.mockRestore();
    await retry();
    const done = await ended(id);
    expect(done).toMatchObject({ state: "passed", detail: null, rounds: 2 });
    expect(fixes()).toEqual([{ id: done.tipTaskId, state: "COMPLETED" }]);
  });

  it("still stops on a refusal that waiting does not change, and leaves nothing unstarted", async () => {
    await boot(true, true);
    const id = await finished();
    reports = [report(["F1"])];
    vi.spyOn(rig.built.orchestrator, "recompose").mockResolvedValue({ kind: "blocked", reason: "budget_exhausted", pauseKind: "budget_exhausted" });
    await loop(id);
    expect(await ended(id)).toMatchObject({ state: "stopped", reason: "refused", detail: expect.stringContaining("budget_exhausted") as unknown });
    expect(fixes().map((f) => f.state)).toEqual(["CANCELLED"]);
  });

  it("starts nothing in a workspace that closed while the fix was composed, and starts it once it reopens", async () => {
    await boot(true, true, true);
    const id = await finished();
    reports = [report(["F1"]), report([], 2)];
    const real = rig.built.orchestrator.recompose.bind(rig.built.orchestrator);
    const composing = vi.spyOn(rig.built.orchestrator, "recompose").mockImplementationOnce(async (...a) => {
      const composed = await real(...a);
      admit("close");
      return composed;
    });
    await loop(id);
    await waits("the workspace is closed");
    await retry();
    expect([composing.mock.calls.length, runs.length, fixes().map((f) => f.state)]).toEqual([1, 2, ["CREATED"]]);
    admit("settle");
    admit("reopen");
    await retry();
    const done = await ended(id);
    expect(done).toMatchObject({ state: "passed", rounds: 2 });
    expect(fixes()).toEqual([{ id: done.tipTaskId, state: "COMPLETED" }]);
  });

  it("starts the same review once a workspace that closed under it reopens", async () => {
    await boot(true, true, true);
    const id = await finished();
    reports = [report([])];
    const deps = (rig.built.reviewLoops as unknown as { d: ReviewLoopDeps }).d;
    const { launch } = deps;
    deps.launch = async (...a) => { deps.launch = launch; admit("close"); return launch(...a); };
    await loop(id);
    await waits("the workspace is closed");
    const reviews = () => rig.db.prepare("SELECT t.state FROM task_reviews r JOIN tasks t ON t.id = r.review_task_id").pluck().all();
    expect([runs.length, reviews()]).toEqual([1, ["CREATED"]]);
    admit("settle");
    admit("reopen");
    await retry();
    expect(await ended(id)).toMatchObject({ state: "passed", rounds: 1 });
    expect(reviews()).toEqual(["COMPLETED"]);
  });

  it("cancels the waiting fix when a person stops the loop", async () => {
    await boot(true, true);
    const id = await finished();
    reports = [report(["F1"])];
    vi.spyOn(rig.built.orchestrator, "recompose").mockResolvedValue({ kind: "blocked", reason: "timeout", pauseKind: "intervention_required" });
    await loop(id);
    await waits("Cockpit");
    expect((await post(`/api/tasks/${id}/review-loop/stop`)).statusCode).toBe(200);
    await retry();
    expect((await read(id)).loop).toMatchObject({ state: "stopped", reason: "person" });
    expect(fixes().map((f) => f.state)).toEqual(["CANCELLED"]);
  });

  it("drops a waiting fix whose agent can no longer run it, and waits for the agent instead", async () => {
    await boot(true, true);
    const id = await finished();
    reports = [report(["F1"]), report([], 2)];
    const down = vi.spyOn(rig.built.orchestrator, "recompose").mockResolvedValue({ kind: "blocked", reason: "unreachable", pauseKind: "intervention_required" });
    await loop(id);
    await waits("Cockpit");
    rig.built.cooldowns.penalize(WORKER, "limit", "limit", new Date(Date.now() + 3_600_000).toISOString());
    await retry();
    await waits("cannot run the fix now");
    expect(fixes().map((f) => f.state)).toEqual(["CANCELLED"]);
    rig.built.cooldowns.clear(WORKER);
    down.mockRestore();
    await retry();
    const done = await ended(id);
    expect(done).toMatchObject({ state: "passed", rounds: 2 });
    expect(fixes().map((f) => f.state)).toEqual(["CANCELLED", "COMPLETED"]);
  });

  it("is refused where the plane runs no checks, because no review could pass", async () => {
    await boot(false);
    const res = await post(`/api/tasks/${create()}/review-loop`, {});
    expect([res.statusCode, res.json<{ reason: string }>().reason]).toEqual([409, "no_plane_checks"]);
  });

  it("refuses a second loop, a review, bad limits and a narrow credential", async () => {
    await boot();
    const id = create();
    await loop(id);
    const reason = async (url: string, body: object, headers = rig.auth()) => { const r = await post(url, body, headers); return [r.statusCode, r.json<{ reason?: string }>().reason]; };
    expect(await reason(`/api/tasks/${id}/review-loop`, {})).toEqual([409, "loop_running"]);
    expect(await reason("/api/tasks/nope/review-loop", {})).toEqual([404, "not_found"]);
    for (const bad of [{ maxRounds: 0 }, { maxRounds: 4 }, { maxTokens: -1 }, { rounds: 2 }]) expect(await reason(`/api/tasks/${id}/review-loop`, bad)).toEqual([400, "invalid_input"]);
    expect(await reason(`/api/tasks/${rig.built.tasks.create({ goal: "no repo" }).taskId}/review-loop`, {})).toEqual([409, "no_repository"]);
    expect((await post(`/api/tasks/${id}/review-loop`, {}, {} as never)).statusCode).toBe(401);
  });
});

describe("a loop approved with the plan (API 2.53)", () => {
  const planned = async () => {
    const id = rig.built.tasks.create({ goal: "Implement the helper, add tests, review the diff", constraints: ["Write [FAKE:WRITE:feature.txt]"], repoPath: rig.repo }).taskId;
    const plan = (await rig.built.app.inject({ method: "GET", url: `/api/tasks/${id}/plan`, headers: rig.auth() })).json();
    return { id, plan };
  };
  const tasks = () => (rig.db.prepare("SELECT COUNT(*) AS n FROM tasks").get() as { n: number }).n;

  it("waits for every part, then reviews and fixes the last one, which holds them all", async () => {
    await boot();
    const { id, plan } = await planned();
    expect(plan.team).toMatchObject({ tier: "pair", because: ["review_requested"], loop: { maxRounds: 3, blockedBy: null, taskId: null } });
    const res = await post(`/api/tasks/${id}/plan`, { planDigest: plan.planDigest, reviewLoop: true });
    expect(res.statusCode, res.body).toBe(201);
    const { parts, reviewLoop } = res.json<{ parts: Array<{ taskId: string }>; reviewLoop: ReviewLoop }>();
    const last = parts.at(-1)!.taskId;
    expect(reviewLoop).toMatchObject({ taskId: last, state: "running", rounds: 0 });
    await rig.built.reviewLoops.idle();
    expect(runs).toHaveLength(0); // approving starts nothing
    expect((await rig.built.app.inject({ method: "GET", url: `/api/tasks/${id}/plan`, headers: rig.auth() })).json().team.loop.taskId).toBe(last);
    expect((await post(`/api/tasks/${last}/review-loop/stop`)).statusCode).toBe(200); // a stopped loop is offered again
    expect((await rig.built.app.inject({ method: "GET", url: `/api/tasks/${id}/plan`, headers: rig.auth() })).json().team.loop.taskId).toBeNull();
    await loop(last);
    reports = [report(["F1"], 2), report([], 3)];
    await start(parts[0]!.taskId);
    const done = await ended(last);
    expect(done, JSON.stringify(done)).toMatchObject({ state: "passed", rounds: 2 });
    expect((await read(last)).reviews[0]!.independent).toBe(true);
  });

  it("creates no loop unless asked, and none of the parts when the loop is refused", async () => {
    await boot(false);
    const { id, plan } = await planned();
    expect(plan.team.loop.blockedBy).toBe("no_plane_checks");
    const before = tasks();
    const refused = await post(`/api/tasks/${id}/plan`, { planDigest: plan.planDigest, reviewLoop: true });
    expect([refused.statusCode, refused.json<{ reason: string }>().reason]).toEqual([409, "no_plane_checks"]);
    expect(tasks()).toBe(before);
    const plain = await post(`/api/tasks/${id}/plan`, { planDigest: plan.planDigest });
    expect([plain.statusCode, plain.json<{ reviewLoop: unknown }>().reviewLoop]).toEqual([201, null]);
  });

  describe("when the task that was split is cancelled (API 2.55)", () => {
    const approved = async () => {
      const { id, plan } = await planned();
      const { parts } = (await post(`/api/tasks/${id}/plan`, { planDigest: plan.planDigest, reviewLoop: true })).json<{ parts: Array<{ taskId: string }> }>();
      expect(parts.length).toBeGreaterThan(1);
      return { id, parts: parts.map((p) => p.taskId) };
    };
    const cancel = async (id: string) => {
      const res = await post(`/api/tasks/${id}/cancel`);
      expect(res.statusCode, res.body).toBe(200);
      return res.json<{ ok: true; stillRunning: string[] }>();
    };
    const states = (ids: string[]) => ids.map((id) => rig.built.tasks.get(id)!.state);
    /** The task whose run waits for an approval, and the answer that lets it go on. */
    const held = () => vi.waitFor(() => {
      const row = rig.db.prepare("SELECT r.task_id AS id, a.provider_request_id AS requestId FROM approvals a JOIN runs r ON r.id = a.session_id WHERE a.state = 'pending'").get() as { id: string; requestId: string } | undefined;
      expect(row).toBeTruthy();
      return { id: row!.id, go: () => post(`/api/tasks/${row!.id}/input`, { kind: "approval", requestId: row!.requestId, approved: true }) };
    }, { timeout: 20_000 });
    const quiet = async (id: string) => {
      await vi.waitFor(() => expect(rig.built.tasks.get(id)!.state).toBe("COMPLETED"), { timeout: 20_000 });
      await rig.built.orchestrator.settled(id);
      rig.built.reviewLoops.start();
      await rig.built.reviewLoops.idle();
    };

    it("cancels every part and the loop before anything started, and says the same when asked twice", async () => {
      await boot();
      const { id, parts } = await approved();
      for (let i = 0; i < 2; i++) {
        expect(await cancel(id)).toEqual({ ok: true, stillRunning: [] });
        expect(new Set(states([id, ...parts]))).toEqual(new Set(["CANCELLED"]));
        expect((await read(parts.at(-1)!)).loop).toMatchObject({ state: "stopped", reason: "person", rounds: 0 });
      }
      expect((await post(`/api/tasks/${parts[0]}/start`, { assistantId: WORKER })).statusCode).toBeGreaterThanOrEqual(400);
      expect(runs).toHaveLength(0);
    });

    it("leaves the part that runs, names it, and starts nothing after it", async () => {
      await boot(true, false, false, "prompt-on-escalation");
      const { id, parts } = await approved();
      work = ["[FAKE:APPROVAL]"];
      await start(parts[0]!);
      const run = await held();
      expect(run.id).toBe(parts[0]);
      for (let i = 0; i < 2; i++) expect(await cancel(id)).toEqual({ ok: true, stillRunning: [parts[0]] });
      expect(new Set(states([id, ...parts.slice(1)]))).toEqual(new Set(["CANCELLED"]));
      expect((await run.go()).statusCode).toBe(200);
      await quiet(parts[0]!);
      expect(runs).toHaveLength(1);
      expect((await read(parts.at(-1)!)).loop).toMatchObject({ state: "stopped", reason: "person" });
    });

    it("leaves the fix that runs, names it, and does not review it", async () => {
      await boot(true, false, false, "prompt-on-escalation");
      const { id, parts } = await approved();
      work = [...parts.map(() => ""), "[FAKE:APPROVAL]"];
      reports = [report(["F1"], 2), report([], 3)];
      await start(parts[0]!);
      const fix = await held();
      expect(parts).not.toContain(fix.id);
      expect(await cancel(id)).toEqual({ ok: true, stillRunning: [fix.id] });
      expect(new Set(states(parts))).toEqual(new Set(["COMPLETED"]));
      const before = runs.length;
      await fix.go();
      await quiet(fix.id);
      expect(runs).toHaveLength(before);
      expect((await read(parts.at(-1)!)).loop).toMatchObject({ state: "stopped", reason: "person", rounds: 1 });
    });

    it("leaves the review that runs, names it, and asks for no fix", async () => {
      await boot();
      const { id, parts } = await approved();
      reports = [report(["F1"], 2)];
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      const adapter = rig.built.registry.adapter(REVIEWER);
      const events = adapter.events.bind(adapter);
      vi.spyOn(adapter, "events").mockImplementation(async function* (handle) { await gate; yield* events(handle); });
      await start(parts[0]!);
      await vi.waitFor(() => expect(runs.at(-1)!.assistant).toBe(REVIEWER), { timeout: 20_000 });
      const review = (await read(parts.at(-1)!)).reviews[0]!.reviewTaskId;
      expect(await cancel(id)).toEqual({ ok: true, stillRunning: [review] });
      const before = runs.length;
      release();
      await quiet(review);
      expect(runs).toHaveLength(before);
      expect((await read(parts.at(-1)!)).loop).toMatchObject({ state: "stopped", reason: "person", rounds: 1 });
    });

    it("changes nothing for one part: the others and the parent stay", async () => {
      await boot();
      const { id, parts } = await approved();
      const [first, ...rest] = parts;
      expect(await cancel(first!)).toEqual({ ok: true, stillRunning: [] });
      expect(states([id, first!])).toEqual(["CREATED", "CANCELLED"]);
      for (const s of states(rest)) expect(s).not.toBe("CANCELLED");
      expect((await read(parts.at(-1)!)).loop).not.toMatchObject({ reason: "person" });
    });

    it("cancels all of it or none", async () => {
      await boot();
      const { id, parts } = await approved();
      const before = states([id, ...parts]);
      const real = rig.built.orchestrator.recordCancel.bind(rig.built.orchestrator);
      const spy = vi.spyOn(rig.built.orchestrator, "recordCancel").mockImplementation((t) => { if (t === parts.at(-1)) throw new Error("disk full"); real(t); });
      expect((await post(`/api/tasks/${id}/cancel`)).statusCode).toBe(409);
      expect(states([id, ...parts])).toEqual(before);
      expect((await read(parts.at(-1)!)).loop).toMatchObject({ state: "running" });
      spy.mockRestore();
      expect(await cancel(id)).toEqual({ ok: true, stillRunning: [] });
    });
  });
});
