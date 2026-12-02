/**
 * `aos task estimate` (qcq-03): the CLI side of `GET /api/tasks/:id/estimate` (API 2.15) and
 * `GET /api/tasks/:id/estimates/recorded` (qcq-02, API 2.16). Against a real plane each form
 * reaches exactly its route, `--json` is the served body, and the text keeps API spend,
 * API-equivalent and subscription quota on separate, labelled lines.
 */
import { afterEach, describe, expect, it } from "vitest";
import type { RunEstimate } from "@agent-plane/core";
import type { ParentEstimate } from "@agent-plane/core";
import { breakdownText, spendLines } from "../src/estimate.js";
import { COMMAND_ROUTES } from "../src/task.js";
import { aos, bearer, bootPlane, type Plane } from "./helpers.js";

let plane: Plane | undefined;
afterEach(async () => { await plane?.close(); plane = undefined; });

const task = (argv: string[], opts: { fetchImpl?: typeof fetch } = {}) => aos(plane!, argv, { ...opts, group: "task" });
const recording = (id: string, seen: string[]): typeof fetch => (input, init) => {
  const u = new URL(String(input));
  seen.push(`${init?.method ?? "GET"} ${u.pathname.replace(`/api/tasks/${id}/`, "/api/tasks/:id/")}${u.search}`);
  return fetch(input, init);
};

describe("aos task estimate against a real plane", () => {
  it("prints the served estimate, passes the what-if knobs, and shows the recorded estimate beside the actual", async () => {
    plane = await bootPlane();
    const id = plane.built.tasks.create({ goal: "Document the parser module" }).taskId;

    const seen: string[] = [];
    const asJson = await task(["estimate", id, "--json"], { fetchImpl: recording(id, seen) });
    expect(asJson.code, asJson.err).toBe(0);
    expect(seen).toEqual([...COMMAND_ROUTES.estimate!]);
    const served = await plane.built.app.inject({ method: "GET", url: `/api/tasks/${id}/estimate`, headers: { authorization: `Bearer ${bearer(plane)}` } });
    const body = JSON.parse(asJson.out) as { taskId: string; advisory: boolean; estimate: RunEstimate };
    expect(body).toMatchObject({ taskId: id, advisory: true });
    expect(body.estimate.subject).toEqual((served.json() as { estimate: RunEstimate }).estimate.subject);

    const text = await task(["estimate", id]);
    expect(text.code, text.err).toBe(0);
    expect(text.out).toContain(`Task ${id} · ADVISORY estimate`);
    expect(text.out).toMatch(/Effort: unknown \(not recorded in the execution identity/);
    expect(text.out).toContain("Confidence: unknown · cohort none, 0 run(s)");
    expect(text.out).toMatch(/^ {2}API spend: {10}n\/a/m);
    expect(text.out).toMatch(/^ {2}API-equivalent: {5}n\/a/m);
    expect(text.out).toMatch(/^ {2}subscription quota: /m);
    expect(text.out).toContain("Recommendation (advisory): run-now");
    expect(text.out).toContain("unchanged: acceptance tests, permissions and approval mode, spend limits, dispatch and scheduling");

    const knobs: string[] = [];
    const whatIf = await task(["estimate", id, "--assistant", "fake-b", "--approval-required", "--deadline", "2030-01-06T09:00:00Z"], { fetchImpl: recording(id, knobs) });
    expect(whatIf.code, whatIf.err).toBe(0);
    expect(knobs).toEqual(["GET /api/tasks/:id/estimate?deadline=2030-01-06T09%3A00%3A00Z&approval=required&assistant=fake-b"]);
    expect(whatIf.out).toContain("(what-if: assistant pinned by --assistant)");
    expect(whatIf.out).toContain("Recommendation (advisory): wait-for-approval");

    const none = await task(["estimate", id, "--recorded"]);
    expect(none.code, none.err).toBe(0);
    expect(none.out).toContain("no estimate recorded");

    const res = await plane.built.app.inject({ method: "POST", url: `/api/tasks/${id}/start`, headers: { authorization: `Bearer ${bearer(plane)}` }, payload: { assistantId: "fake-a" } });
    expect(res.statusCode, res.body).toBe(200);
    await plane.built.orchestrator.waitForSettled(id);
    const runId = (res.json() as { runId: string }).runId;

    const rec: string[] = [];
    const recorded = await task(["estimate", id, "--recorded"], { fetchImpl: recording(id, rec) });
    expect(recorded.code, recorded.err).toBe(0);
    expect(rec).toEqual([...COMMAND_ROUTES["estimate --recorded"]!]);
    expect(recorded.out).toContain("estimates recorded at start (1), ADVISORY:");
    expect(recorded.out).toContain(`1. run ${runId} · fake-a · recorded `);
    expect(recorded.out).toMatch(/shown: duration unknown .* run-now/);
    expect(recorded.out).toMatch(/actual: ENDED_OK · duration /);
  });

  it("an unknown task exits 1; misplaced flags exit 2; a body of another shape is refused", async () => {
    plane = await bootPlane();
    const missing = await task(["estimate", "nope"]);
    expect(missing.code).toBe(1);
    expect(missing.err).toMatch(/aos task estimate: no task nope/);
    expect((await task(["estimate"])).code).toBe(2);
    expect((await task(["show", "x", "--recorded"])).code).toBe(2);
    expect((await task(["estimate", "x", "--recorded", "--assistant", "fake-a"])).code).toBe(2);
    const bad = await task(["estimate", "x", "--deadline", "soon"]);
    expect(bad.code).toBe(1);
    expect(bad.err).toMatch(/deadline must be an ISO instant/);

    const id = plane.built.tasks.create({ goal: "Plan the parser module" }).taskId;
    const wrong: typeof fetch = async () => new Response(JSON.stringify({ taskId: id, advisory: true }), { status: 200 });
    const r = await task(["estimate", id], { fetchImpl: wrong });
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/not the run-estimate v1 shape, so nothing is shown: estimate is missing/);
    expect(r.out).toBe("");
  });
});

describe("aos task estimate --breakdown against a real plane", () => {
  const sub = async (parent: string, goal: string, extra: Record<string, unknown> = {}) => {
    const res = await plane!.built.app.inject({ method: "POST", url: `/api/tasks/${parent}/subtasks`, headers: { authorization: `Bearer ${bearer(plane!)}` }, payload: { goal, ...extra } });
    expect(res.statusCode, res.body).toBe(201);
    return (res.json() as { taskId: string }).taskId;
  };

  it("prints the served parent estimate, reaches exactly its route, and --json is the served body", async () => {
    plane = await bootPlane();
    const p = plane.built.tasks.create({ goal: "Ship the typed helpers" }).taskId;
    const a = await sub(p, "Add a typed helper to the scanner");
    const b = await sub(p, "Add a typed helper to the emitter", { wait: { kind: "dependency", dependsOn: [a] } });

    const seen: string[] = [];
    const asJson = await task(["estimate", p, "--breakdown", "--json"], { fetchImpl: recording(p, seen) });
    expect(asJson.code, asJson.err).toBe(0);
    expect(seen).toEqual([...COMMAND_ROUTES["estimate --breakdown"]!]);
    const served = await plane.built.app.inject({ method: "GET", url: `/api/tasks/${p}/estimate/breakdown`, headers: { authorization: `Bearer ${bearer(plane)}` } });
    const body = JSON.parse(asJson.out) as ParentEstimate;
    expect(body).toMatchObject({ estimatorVersion: "parent-estimate/1", advisory: true, parentTaskId: p });
    expect(body.children.map((c) => c.taskId)).toEqual([a, b]);
    expect(body.overhead).toEqual((served.json() as ParentEstimate).overhead);

    const text = await task(["estimate", p, "--breakdown"]);
    expect(text.code, text.err).toBe(0);
    expect(text.out).toContain(`Task ${p} · ADVISORY parent estimate · parent-estimate/1 as of `);
    expect(text.out).toContain("2 subtask(s)");
    expect(text.out).toContain("they are not quartiles of the sum");
    // No history: every total is "unknown", never zero, and the reasons are printed.
    expect(text.out).toMatch(/^ {2}duration, serial: {8}unknown/m);
    expect(text.out).toMatch(/^ {2}duration, critical path: unknown/m);
    expect(text.out).toMatch(/^ {2}tokens in: {15}unknown/m);
    expect(text.out).toMatch(/^ {2}API-equivalent: {10}unknown .*not spend/m);
    expect(text.out).toContain(`1. ${a} · CREATED · confidence unknown`);
    expect(text.out).toMatch(/^ {2}planning: {5}not applicable \(operator-authored decomposition/m);
    expect(text.out).toMatch(/^ {2}handoff: {6}no evidence/m);
    expect(text.out).toContain("Not totalled, because:");
    expect(text.out).toContain("Advisory: nothing here starts, defers or refuses any task.");
    expect(text.out).not.toMatch(/\$0\.0000|0 min/);
  });

  it("a task with no subtasks prints an empty parent estimate with every total unknown", async () => {
    plane = await bootPlane();
    const id = plane.built.tasks.create({ goal: "Document the parser module" }).taskId;
    const r = await task(["estimate", id, "--breakdown"]);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("0 subtask(s)");
    expect(r.out).toContain("  - no children");
    expect(r.out).not.toContain("Subtasks:");
  });

  it("an unknown task exits 1, misplaced flags exit 2, an older plane and another shape are refused", async () => {
    plane = await bootPlane();
    const missing = await task(["estimate", "nope", "--breakdown"]);
    expect(missing.code).toBe(1);
    expect(missing.err).toMatch(/no task nope/);
    expect((await task(["estimate", "x", "--breakdown", "--recorded"])).code).toBe(2);
    expect((await task(["estimate", "x", "--breakdown", "--assistant", "fake-a"])).code).toBe(2);
    expect((await task(["estimate", "x", "--breakdown", "--deadline", "2030-01-06T09:00:00Z"])).code).toBe(2);
    expect((await task(["show", "x", "--breakdown"])).code).toBe(2);

    const id = plane.built.tasks.create({ goal: "Plan the parser module" }).taskId;
    const old: typeof fetch = async () => new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    const predates = await task(["estimate", id, "--breakdown"], { fetchImpl: old });
    expect(predates.code).toBe(1);
    expect(predates.err).toMatch(/predates API 2\.30/);
    const wrong: typeof fetch = async () => new Response(JSON.stringify({ parentTaskId: id, advisory: true, estimatorVersion: "parent-estimate/2" }), { status: 200 });
    const r = await task(["estimate", id, "--breakdown"], { fetchImpl: wrong });
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/not the parent-estimate\/1 shape, so nothing is shown: estimatorVersion is "parent-estimate\/2"/);
    expect(r.out).toBe("");
  });
});

describe("breakdownText", () => {
  const part = (over: Partial<ParentEstimate["overhead"]["handoff"]>): ParentEstimate["overhead"]["handoff"] => ({
    status: "observed", method: "extra-runs-per-task/1", confidence: "medium", expectedCount: { mean: 0.5, share: null },
    durationMs: { low: 0, typical: 60_000, high: 600_000 }, tokens: { input: { low: 0, typical: 1000, high: 20_000 }, output: { low: 0, typical: 100, high: 2000 } },
    costUsd: null, sampleSize: 8, evidence: { taskIds: [], runIds: [] }, missing: [], ...over,
  });
  const body = (over: Partial<ParentEstimate> = {}): ParentEstimate => ({
    estimatorVersion: "parent-estimate/1", advisory: true, asOf: "2030-01-06T08:00:00.000Z", parentTaskId: "P", children: [],
    overhead: { planning: part({ status: "not-applicable", missing: ["operator-authored decomposition: planning time and tokens are not observed"], expectedCount: null, durationMs: null, tokens: { input: null, output: null }, sampleSize: 0 }),
      handoff: part({}), retry: part({ status: "no-evidence", missing: ["child C: retry: no comparable ended tasks"], durationMs: null, expectedCount: null, tokens: { input: null, output: null }, sampleSize: 0 }), verification: part({}) },
    totals: { tokens: { input: null, output: null }, spend: { apiUsd: null, apiEquivalentUsd: { low: 0.5, typical: 1.25, high: 3 } },
      durationMs: { serial: { low: 60_000, typical: 120_000, high: 300_000 }, criticalPath: null, order: "none" }, confidence: "low", missing: ["child C: retry: no comparable ended tasks"] },
    warnings: ["serial and critical-path durations do not model the account concurrency limit or K4b resource pools"],
    ...over,
  });

  it("prints a served range as low / typical / high, labels API-equivalent as not spend, and says what is missing", () => {
    const text = breakdownText(body());
    expect(text).toMatch(/duration, serial: {8}1 min \/ 2 min \/ 5 min/);
    expect(text).toContain("duration, critical path: n/a (no dependency waits declared)");
    expect(text).toMatch(/API-equivalent: {10}\$0\.5000 \/ \$1\.25 \/ \$3\.00 \(what the tokens would cost on the API; not spend\)/);
    expect(text).toMatch(/API spend: {15}unknown/);
    expect(text).toMatch(/handoff: {6}medium · duration 0s \/ 1 min \/ 10 min .* 8 sample\(s\) · 0\.50 extra run\(s\) per task/);
    expect(text).toMatch(/retry: {8}no evidence \(child C: retry: no comparable ended tasks\)/);
    expect(text).toContain("  - serial and critical-path durations do not model the account concurrency limit");
  });

  it("a child with no estimate and an ended child's actual are both shown as served", () => {
    const text = breakdownText(body({ children: [
      { taskId: "C1", state: "CREATED", estimate: null, actual: null },
      { taskId: "C2", state: "COMPLETED", estimate: null, actual: { durationMs: 720_000, tokens: { input: 30_000, output: 3_000 }, costUsd: 0.9, costMethod: "measured" } },
    ] }));
    expect(text).toContain("1. C1 · CREATED · no run estimate");
    expect(text).toContain("2. C2 · COMPLETED · no run estimate");
    expect(text).toContain("actual: duration 12 min · tokens in 30k · out 3000 · cost $0.9000 (measured)");
  });
});

describe("spendLines", () => {
  const spend = (over: Partial<RunEstimate["spend"]>): RunEstimate["spend"] => ({
    billing: "subscription", billingBasis: "provider default", apiUsd: null, apiEquivalentUsd: null, subscriptionQuota: null, ...over,
  });

  it("never prints API-equivalent dollars as spend", () => {
    const lines = spendLines(spend({ apiEquivalentUsd: { low: 0.5, typical: 1.25, high: 3 },
      subscriptionQuota: { bucket: "five_hour", usedPercent: 82, resetsAt: "2030-01-06T12:00:00Z", observedAt: "2030-01-06T08:00:00Z", perRunShare: "unknown" } }));
    expect(lines[1]).toBe("  API spend:          n/a (not API-billed)");
    expect(lines[2]).toBe("  API-equivalent:     $0.5000 / $1.25 / $3.00 (what the tokens would cost on the API; not spend)");
    expect(lines[3]).toContain("five_hour at 82%");
    expect(lines[3]).toContain("per-run share unknown");
  });

  it("an API-billed runtime shows spend and no API-equivalent", () => {
    const lines = spendLines(spend({ billing: "api", apiUsd: { low: 0.01, typical: 0.02, high: 0.04 } }));
    expect(lines[1]).toBe("  API spend:          $0.0100 / $0.0200 / $0.0400");
    expect(lines[2]).toBe("  API-equivalent:     n/a (not subscription-billed)");
  });
});
