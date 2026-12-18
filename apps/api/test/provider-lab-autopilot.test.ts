import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { runAutopilot } from "../src/provider-lab/autopilot.js";
import { cases, maxRequests, timeouts, type scheduledExperiment } from "../src/provider-lab/gemini-experiment.js";
import { scheduledV2, type RetryOptions } from "../src/provider-lab/scheduled-retry.js";
import type { LabRun, Trial } from "../src/provider-lab/report.js";

const policy = { enabled: true, freeTierProjectWithoutBilling: true, dailyRequestBudget: 36, approvedModels: ["gemini-fake"] };
const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(path => rmSync(path, { recursive: true })));

function harness() {
  const state = mkdtempSync(join(tmpdir(), "aos-lab-test-"));
  roots.push(state);
  let day = 1;
  let hour = 2, minute = 0;
  let scenario: "good" | "temporary" | "unavailable" | "bad" = "good";
  const now = () => new Date(Date.UTC(2026, 11, day, hour, minute));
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
      requestOffsetsMs: trials.map((_, index) => index * experiment.minimumRequestIntervalMs),
    };
  });
  const deps = { run, now, preflight: vi.fn() };
  return {
    retry: (options: RetryOptions = { serviceTimeoutSeconds: 1200 }, preview = false) =>
      runAutopilot(policy, state, preview, deps, options),
    retrySummary: () => JSON.parse(readFileSync(join(state, scheduledV2, "autopilot.json"), "utf8")),
    setHour: (value: number, minutes = 0) => { hour = value; minute = minutes; },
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

it("isolates V2 evidence while sharing V1 reservations and preserving the three-window gate", async () => {
  const lab = harness();
  await lab.tick();
  const original = lab.summary();
  expect(await lab.retry()).toBe("UTC day already reserved.");
  expect(lab.retrySummary().decisions[0].attempts).toBe(0);
  for (const day of [2, 3, 4]) {
    lab.setDay(day);
    await lab.retry();
    expect(lab.retrySummary().recommendations).toHaveLength(day === 4 ? 1 : 0);
  }
  expect(lab.summary()).toEqual(original);
  expect(lab.run.mock.calls[1]![0]).toMatchObject({ id: scheduledV2, minimumRequestIntervalMs: 20000 });
  expect(await lab.tick()).toBe("UTC day already reserved.");
  expect(lab.run).toHaveBeenCalledTimes(4);
});

it("rejects short service timeouts, pacing changes and UTC rollover without spending the day", async () => {
  const lab = harness();
  await expect(lab.retry({ serviceTimeoutSeconds: 600 })).rejects.toThrow("1200");
  await expect(lab.retry({ serviceTimeoutSeconds: 1200, intervalSeconds: 14 })).rejects.toThrow("15–20");
  expect(await lab.retry(undefined, true)).toContain("20s spacing");
  lab.setHour(23, 55);
  expect(await lab.retry()).toContain("UTC day rollover");
  lab.setHour(2);
  expect(lab.run).not.toHaveBeenCalled();
  await lab.retry({ serviceTimeoutSeconds: 1200, intervalSeconds: 15 });
  lab.setDay(2);
  await expect(lab.retry()).rejects.toThrow("Cannot change pacing");
  expect(lab.run).toHaveBeenCalledTimes(1);
});

it("backs off whole V2 batches across restarts without consuming a blocked slot", async () => {
  const lab = harness();
  lab.setScenario("temporary");
  for (const day of [1, 2, 3]) {
    lab.setDay(day);
    expect(await lab.retry()).toContain("deferred after provider failure");
    const decision = lab.retrySummary().decisions[0];
    expect(decision.evidence).toEqual([]);
    const delay = Date.parse(decision.retryNotBefore) - Date.UTC(2026, 11, day, 2);
    const minimum = 6 * 2 ** (day - 1) * 3600000;
    expect(delay).toBeGreaterThanOrEqual(minimum);
    expect(delay).toBeLessThan(minimum + 60000);
  }
  lab.setDay(4);
  lab.setHour(1);
  expect(await lab.retry()).toContain("backoff active");
  lab.setHour(3);
  lab.setScenario("good");
  expect(await lab.retry()).toContain("eligible");
  expect(lab.retrySummary().decisions[0].retryNotBefore).toBeUndefined();
  expect(lab.run).toHaveBeenCalledTimes(4);
});
