/**
 * qcq-06 S3: `GET /api/tasks/:id/estimate/breakdown` (API 2.30), the advisory parent estimate, over
 * real routes, fake assistants, FAKE usage records and history seeded as durable rows. The served
 * bodies validate against `contracts/run-estimate/v1/task-estimate-breakdown.schema.json`. The
 * arithmetic is core's (`parent-estimate.test.ts`); these tests prove the api gathers the right
 * records, serves the contract, writes nothing and leaves `run-estimate/1` alone.
 * The clock runs from Sunday 2030-01-06 10:00 Asia/Jerusalem; seeded history ends in 2029.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { afterEach, describe, expect, it } from "vitest";
import type { ParentEstimate } from "@agent-plane/core";
import type { TaskEstimate } from "../src/modules/run-estimate.js";
import { bootRig, reaches, type Rig } from "./helpers/composer-cockpit.js";

const CONTRACT = join(import.meta.dirname, "../../../contracts/run-estimate/v1");
const BASE = "https://agent-plane.local/contracts/run-estimate/v1/";
const SUN_1000 = Date.parse("2030-01-06T08:00:00.000Z");

function validator() {
  const ajv = new Ajv2020({ strict: true, allErrors: true });
  for (const name of ["run-estimate", "task-estimate-breakdown"]) ajv.addSchema(JSON.parse(readFileSync(join(CONTRACT, `${name}.schema.json`), "utf8")));
  const validate = ajv.getSchema(`${BASE}task-estimate-breakdown.schema.json`)!;
  return (body: unknown) => (validate(body) ? null : validate.errors);
}

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

async function boot() {
  const t0 = Date.now();
  rig = await bootRig({ assistants: { "fake-a": { provider: "fake" } }, enabled: false, now: () => new Date(SUN_1000 + (Date.now() - t0)) });
  return rig;
}
const inject = (url: string, headers = rig!.auth()) => rig!.built.app.inject({ method: "GET", url, headers });
async function breakdown(parentId: string) {
  const res = await inject(`/api/tasks/${parentId}/estimate/breakdown`);
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as ParentEstimate;
}
const parent = (goal = "Ship the export feature") => rig!.built.tasks.create({ goal }).taskId;
async function child(parentId: string, goal: string, extra: Record<string, unknown> = {}) {
  const res = await rig!.built.app.inject({ method: "POST", url: `/api/tasks/${parentId}/subtasks`, headers: rig!.auth(), payload: { goal, ...extra } });
  expect(res.statusCode, res.body).toBe(201);
  return (res.json() as { taskId: string }).taskId;
}
const writes = () => rig!.db.prepare(
  "SELECT (SELECT COUNT(*) FROM routing_decisions) AS routing, (SELECT COUNT(*) FROM dispatches) AS dispatches, (SELECT COUNT(*) FROM wait_conditions) AS waits, (SELECT COUNT(*) FROM run_estimates) AS estimates, (SELECT COUNT(*) FROM runs) AS runs, (SELECT COUNT(*) FROM tasks) AS tasks",
).get();

let seq = 0;
const iso = (minutes: number) => new Date(Date.parse("2029-12-01T00:00:00.000Z") + minutes * 60_000).toISOString();
/** One ended task with the given runs `[state, startMin, endMin, handoffTrigger | null]`, first run carrying FAKE usage. */
async function seedHistory(goal: string, runs: ReadonlyArray<readonly [string, number, number, string | null]>) {
  const taskId = `AG-hist${++seq}`;
  const at = iso(runs[0]![1]);
  rig!.db.prepare("INSERT INTO tasks (id, goal, state, profile, envelope, intent_json, created_at, updated_at) VALUES (?, ?, 'COMPLETED', 'auto', '{}', '{}', ?, ?)").run(taskId, goal, at, at);
  let prev: string | null = null;
  const ids: string[] = [];
  for (const [i, [state, start, end, trigger]] of runs.entries()) {
    const runId = `run_hist${seq}_${i}`;
    rig!.db.prepare("INSERT INTO runs (id, task_id, assistant_id, state, started_at, ended_at) VALUES (?, ?, 'fake-a', ?, ?, ?)").run(runId, taskId, state, iso(start), iso(end));
    if (trigger) rig!.db.prepare("INSERT INTO handoffs (id, task_id, from_run_id, to_run_id, trigger, at) VALUES (?, ?, ?, ?, ?, ?)").run(`ho_hist${seq}_${i}`, taskId, prev, runId, trigger, iso(start));
    ids.push(runId);
    prev = runId;
  }
  // The first run is a Harness run: an execution request (origin fresh) and one completed verification run of 3 minutes.
  const erId = `er_hist${seq}`, planId = `vpr_hist${seq}`, fingerprint = `fp_hist${seq}`;
  rig!.db.prepare(
    `INSERT INTO execution_requests (id, task_id, attempt, assistant_id, routing_decision_ref, request_fingerprint, fingerprint_algorithm, prompt_source,
       rendered_prompt_digest, policy, verification, origin, canonical_projection, created_at)
     VALUES (?, ?, 1, 'fake-a', 'rd', 'fp', 'sha256', 'fresh', 'digest', '{}', '[]', '{"kind":"fresh"}', '{}', ?)`,
  ).run(erId, taskId, at);
  rig!.db.prepare("UPDATE runs SET execution_request_id = ? WHERE id = ?").run(erId, ids[0]);
  const plan = JSON.stringify({ schemaVersion: 1, planRevisionId: planId, revision: 1, planFingerprint: fingerprint, fingerprintAlgorithm: "sha256-canonical-verification-plan-v1", checks: [], decisions: [] });
  rig!.db.prepare(
    `INSERT INTO verification_plan_revisions (id, session_id, execution_request_id, revision, plan_fingerprint, fingerprint_algorithm, plan, reason, created_at)
     VALUES (?, ?, ?, 1, ?, 'sha256-canonical-verification-plan-v1', ?, 'initial', ?)`,
  ).run(planId, ids[0], erId, fingerprint, plan, at);
  rig!.db.prepare(
    `INSERT INTO verification_runs (id, session_id, execution_request_id, plan_revision_id, state, claim_token, claimed_at, evaluation, artifacts, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'completed', 'tok', ?, '{}', '{}', ?, ?)`,
  ).run(`vr_hist${seq}`, ids[0], erId, planId, iso(runs[0]![2]), iso(runs[0]![2]), iso(runs[0]![2] + 3));
  for (const [i, runId] of ids.entries()) {
    const posted = await rig!.postUsage({ eventId: `evt-hist${seq}-${i}`, runId, accounting: "cumulative", tokensIn: 40_000 + seq * 1_000, tokensOut: 4_000, apiEquivalentUsd: 1 });
    expect(posted.status).toBe(201);
  }
  return { taskId, runIds: ids };
}

describe("GET /api/tasks/:id/estimate/breakdown", () => {
  it("404s an unknown task and needs routing.read", async () => {
    await boot();
    expect((await rig!.built.app.inject({ method: "GET", url: "/api/tasks/nope/estimate/breakdown" })).statusCode).toBe(401);
    expect((await inject("/api/tasks/nope/estimate/breakdown", rig!.usageAuth())).statusCode).toBe(403);
    expect((await inject("/api/tasks/nope/estimate/breakdown")).statusCode).toBe(404);
  });

  it("a task with no children answers with empty children and every total null, never zero", async () => {
    await boot();
    const check = validator();
    const body = await breakdown(parent());
    expect(check(body)).toBeNull();
    expect(body).toMatchObject({
      estimatorVersion: "parent-estimate/1", advisory: true, children: [],
      totals: { tokens: { input: null, output: null }, spend: { apiUsd: null, apiEquivalentUsd: null }, durationMs: { serial: null, criticalPath: null, order: "none" }, confidence: "unknown" },
    });
    expect(body.totals.missing).toContain("no children");
  });

  it("children with no history: each child's estimate is its own run estimate, totals are null and name what is missing", async () => {
    await boot();
    const check = validator();
    const p = parent();
    const a = await child(p, "Write the migration for the export table"), b = await child(p, "Add the export route");
    const before = writes();
    const body = await breakdown(p);
    expect(writes()).toEqual(before);
    expect(check(body)).toBeNull();
    expect(body.children.map((c) => c.taskId)).toEqual([a, b]);
    expect(body.children.every((c) => c.state === "CREATED" && c.actual === null)).toBe(true);
    expect(body.overhead.planning).toMatchObject({ status: "not-applicable", durationMs: null });
    expect(body.overhead.handoff.status).toBe("no-evidence");
    expect(body.overhead.retry.status).toBe("no-evidence");
    expect(body.totals).toMatchObject({ tokens: { input: null, output: null }, durationMs: { serial: null, criticalPath: null } });
    expect(body.totals.missing.length).toBeGreaterThan(0);
    // "Unchanged": a child's part is exactly what its own estimate route serves (asOf apart).
    const own = (await inject(`/api/tasks/${a}/estimate`)).json() as TaskEstimate;
    expect({ ...body.children[0]!.estimate!, asOf: "" }).toEqual({ ...own.estimate, asOf: "" });
  });

  it("measures handoff and retry overhead from history, sums children, and orders by dependency waits", async () => {
    await boot();
    const check = validator();
    // Four comparable ended tasks. Each ran 10 min, then needed one more run: two after a quota handoff,
    // two after a failure (a `failure` handoff row, the first run ended in error).
    for (let i = 0; i < 2; i++) await seedHistory("Add a typed helper to the parser", [["ENDED_OK", i * 100, i * 100 + 10, null], ["ENDED_OK", i * 100 + 15, i * 100 + 20, "quota"]]);
    for (let i = 2; i < 4; i++) await seedHistory("Add a typed helper to the lexer", [["ENDED_ERROR", i * 100, i * 100 + 10, null], ["ENDED_OK", i * 100 + 12, i * 100 + 18, "failure"]]);
    const p = parent();
    const a = await child(p, "Add a typed helper to the formatter");
    const b = await child(p, "Add a typed helper to the printer", { wait: { kind: "dependency", dependsOn: [a] } });
    const before = writes();
    const body = await breakdown(p);
    expect(writes()).toEqual(before);
    expect(check(body)).toBeNull();

    expect(body.overhead.handoff).toMatchObject({ status: "observed", sampleSize: 4 * 2, expectedCount: { share: null } });
    expect(body.overhead.retry).toMatchObject({ status: "observed", sampleSize: 4 * 2 });
    expect(body.overhead.handoff.evidence.runIds).toHaveLength(4); // 2 tasks x 1 handoff run x 2 children
    expect(body.overhead.retry.evidence.runIds).toHaveLength(4);
    // Verification: 3 minutes in every cohort task, no model tokens (a command check), summed over two children.
    expect(body.overhead.verification).toMatchObject({ status: "observed", durationMs: { low: 2 * 3 * 60_000, typical: 2 * 3 * 60_000, high: 2 * 3 * 60_000 }, tokens: { input: { high: 0 }, output: { high: 0 } } });
    // Half the cohort tasks had a handoff run (5 min of work plus the 5 min wait after the previous run),
    // so the median task had none and the upper quartile carries the 10 minutes, summed over two children.
    expect(body.overhead.handoff.durationMs).toEqual({ low: 0, typical: 0, high: 2 * 10 * 60_000 });
    expect(body.overhead.retry.durationMs).toEqual({ low: 0, typical: 0, high: 2 * (2 + 6) * 60_000 });
    expect(body.totals.durationMs.order).toBe("dependency-waits");
    expect(body.totals.durationMs.serial).not.toBeNull();
    expect(body.totals.durationMs.criticalPath).not.toBeNull();
    expect(body.totals.durationMs.criticalPath!.typical).toBeLessThanOrEqual(body.totals.durationMs.serial!.typical);
    expect(body.warnings.join("\n")).toMatch(/concurrency limit/);
    expect(body.warnings.join("\n")).toMatch(/planning overhead is not observed/);
    // The children's own estimates still come from the same history (run-estimate/1 counts runs: 4 tasks x 2).
    expect(body.children.map((c) => c.estimate?.evidence.sampleSize)).toEqual([8, 8]);
    expect(body.totals.tokens.input).not.toBeNull();
    expect(body.totals.tokens.output).not.toBeNull();
    expect(b).toBeDefined();
  });

  it("an ended child carries its actual, read from its own runs", async () => {
    await boot();
    const check = validator();
    const p = parent();
    const a = await child(p, "Add a typed helper to the formatter");
    await child(p, "Add a typed helper to the printer");
    const at = iso(5_000);
    rig!.db.prepare("INSERT INTO runs (id, task_id, assistant_id, state, started_at, ended_at) VALUES ('run_done_a', ?, 'fake-a', 'ENDED_OK', ?, ?)").run(a, at, iso(5_012));
    rig!.db.prepare("UPDATE tasks SET state = 'COMPLETED' WHERE id = ?").run(a);
    const posted = await rig!.postUsage({ eventId: "evt-done-a", runId: "run_done_a", accounting: "cumulative", tokensIn: 30_000, tokensOut: 3_000, apiEquivalentUsd: 0.9 });
    expect(posted.status).toBe(201);
    const body = await breakdown(p);
    expect(check(body)).toBeNull();
    const done = body.children.find((c) => c.taskId === a)!;
    expect(done.state).toBe("COMPLETED");
    expect(done.actual).toMatchObject({ durationMs: 12 * 60_000, tokens: { input: 30_000, output: 3_000 } });
    expect(body.children.find((c) => c.taskId !== a)!.actual).toBeNull();
  });

  it("is a read: no routing decision, dispatch, wait, estimate, run or task is written, and the parent is unchanged", async () => {
    await boot();
    const p = parent();
    await child(p, "Add a typed helper to the formatter");
    await child(p, "Add a typed helper to the printer");
    const before = writes();
    const state = rig!.built.tasks.get(p);
    for (let i = 0; i < 3; i++) await breakdown(p);
    expect(writes()).toEqual(before);
    expect(rig!.built.tasks.get(p)).toEqual(state);
  });

  it("dispatch ignores the link and the breakdown: a subtask starts and ends like any task, and its parent is untouched", async () => {
    await boot();
    const p = parent();
    const a = await child(p, "Add a typed helper to the formatter");
    const first = await breakdown(p);
    const res = await rig!.built.app.inject({ method: "POST", url: `/api/tasks/${a}/start`, headers: rig!.auth(), payload: { assistantId: "fake-a" } });
    expect(res.statusCode, res.body).toBe(200);
    expect(await reaches(rig!.built, a, ["COMPLETED", "FAILED", "CANCELLED", "WAITING_INPUT"])).toBe("COMPLETED");
    expect(rig!.built.tasks.get(p)).toMatchObject({ state: "CREATED", parent_task_id: null });
    // Once the child has ended, the breakdown reads its actual from the run; the parent is still not a runnable task.
    const second = await breakdown(p);
    expect(first.children[0]!.actual).toBeNull();
    expect(second.children[0]).toMatchObject({ taskId: a, state: "COMPLETED", actual: { durationMs: expect.any(Number) } });
  });
});
