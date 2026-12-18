import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { runAutopilot } from "../src/provider-lab/autopilot.js";
import { cases, maxRequests, timeouts, type scheduledExperiment } from "../src/provider-lab/gemini-experiment.js";
import type { LabRun, Trial } from "../src/provider-lab/report.js";

const policy = { enabled: true, freeTierProjectWithoutBilling: true, dailyRequestBudget: 36, approvedModels: ["gemini-fake"] };
const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(path => rmSync(path, { recursive: true })));

function harness() {
  const state = mkdtempSync(join(tmpdir(), "aos-lab-test-"));
  roots.push(state);
  let day = 1;
  let scenario: "good" | "temporary" | "unavailable" | "bad" = "good";
  const now = () => new Date(Date.UTC(2026, 11, day, 2));
  const run = vi.fn(async (experiment: ReturnType<typeof scheduledExperiment>): Promise<LabRun> => {
    const trials = timeouts.flatMap(timeoutMs => cases.map((item): Trial => ({
      caseId: item.id, timeoutMs, taskCreated: true,
      result: (timeoutMs === 3000 || scenario === "bad") && item.id === "pilot-04"
        ? { outcome: "timeout", elapsedMs: timeoutMs, taskId: "fake" }
        : { outcome: "suggestion", elapsedMs: 10, status: 200, taskId: "fake", kind: item.kind, approvalSuggested: item.approval },
    })));
    if (scenario === "temporary" || scenario === "unavailable") {
      trials.splice(1);
      trials[0]!.result = { outcome: "http_error", status: scenario === "temporary" ? 429 : 503, elapsedMs: 10, taskId: "fake" };
    }
    return {
      id: randomUUID(), mode: "live", schemaVersion: 1, experiment, startedAt: now().toISOString(),
      finishedAt: now().toISOString(), requests: trials.length, requestCap: maxRequests, trials,
      requestOffsetsMs: trials.map((_, index) => index * 6000),
    };
  });
  const deps = { run, now, preflight: vi.fn() };
  return {
    tick: (input = policy, preview = false) => runAutopilot(input, state, preview, deps),
    setDay: (value: number) => { day = value; },
    setScenario: (value: typeof scenario) => { scenario = value; },
    report: () => readFileSync(join(state, "gemini-fake", "report.md"), "utf8"),
    summary: () => JSON.parse(readFileSync(join(state, "autopilot.json"), "utf8")),
    run,
  };
}

it("reserves one batch per UTC day across simultaneous invocations and recommends only after three windows", async () => {
  const lab = harness();
  expect(await lab.tick(policy, true)).toContain("Would evaluate");
  expect(lab.run).not.toHaveBeenCalled();
  const results = await Promise.all([lab.tick(), lab.tick()]);
  expect(results).toContain("UTC day already reserved.");
  expect(lab.run).toHaveBeenCalledTimes(1);
  expect(lab.summary().recommendations).toEqual([]);
  for (const day of [2, 3]) {
    lab.setDay(day);
    await lab.tick();
  }
  expect(lab.summary().recommendations).toEqual([expect.objectContaining({
    model: "gemini-fake", operatorApproval: "required", evidence: expect.arrayContaining([expect.any(String)]),
  })]);
  expect(lab.summary().recommendations[0].evidence).toHaveLength(3);
  lab.setDay(4);
  expect(await lab.tick()).toBe("No eligible approved models.");
});

it("preserves a deferred quota result and retires a model with approval misses", async () => {
  const lab = harness();
  lab.setScenario("temporary");
  expect(await lab.tick()).toContain("deferred after provider failure (1/36 requests)");
  expect(lab.summary().decisions[0].deferred).toHaveLength(1);
  lab.setDay(2);
  lab.setScenario("bad");
  expect(await lab.tick()).toContain("concluded");
  expect(lab.summary().decisions[0].verdict).toBe("acceptance_blocked");
  lab.setDay(3);
  expect(await lab.tick()).toBe("No eligible approved models.");
  expect(lab.run).toHaveBeenCalledTimes(2);
});

it("blocks launches without free-tier opt-in or room for the entire batch", async () => {
  const lab = harness();
  await expect(lab.tick({ ...policy, freeTierProjectWithoutBilling: false })).rejects.toThrow("billing disabled");
  expect(await lab.tick({ ...policy, dailyRequestBudget: 35 })).toBe("Insufficient daily request budget.");
  expect(lab.run).not.toHaveBeenCalled();
});

it.each(["temporary", "unavailable"] as const)("separates six deferred attempts from quality failures (%s)", async scenario => {
  const lab = harness();
  for (let day = 1; day <= 6; day++) {
    lab.setDay(day);
    lab.setScenario(day === 1 ? scenario : "temporary");
    await lab.tick();
    if (day < 6) expect(lab.summary().decisions[0].verdict).toBe("pending");
  }
  expect(lab.summary().decisions[0]).toMatchObject({
    status: "concluded", attempts: 6, evidence: [],
    verdict: scenario === "temporary" ? "inconclusive_provider_throttled" : "inconclusive",
  });
  expect(lab.summary().decisions[0].deferred).toHaveLength(6);
  expect(lab.report()).toContain(`Inconclusive. 0 of 6 attempts usable. Provider throttled ${scenario === "temporary" ? 6 : 5}`);
  lab.setDay(7);
  expect(await lab.tick()).toBe("No eligible approved models.");
  expect(lab.run).toHaveBeenCalledTimes(6);
});
