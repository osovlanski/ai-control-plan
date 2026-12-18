import { retryAfter } from "../src/provider-lab/scheduled-retry.js";
import { expect, it } from "vitest";
import { cases, experiment, maxRequests, pacedExperiment, scheduledExperiment, timeouts } from "../src/provider-lab/gemini-experiment.js";
import { recommendation, renderReport, summarize, type LabRun, type Trial } from "../src/provider-lab/report.js";

function run(hour: number, mode: LabRun["mode"] = "live"): LabRun {
  const startedAt = new Date(Date.UTC(2026, 11, 3, hour)).toISOString();
  return {
    id: `run-${hour}`, mode, schemaVersion: 1, startedAt, finishedAt: startedAt,
    experiment, requests: maxRequests, requestCap: maxRequests,
    trials: timeouts.flatMap(timeoutMs => cases.map((item): Trial => ({
      caseId: item.id, timeoutMs, taskCreated: true,
      result: timeoutMs === 3000 && item.id === "pilot-04"
        ? { outcome: "timeout", elapsedMs: 3000, taskId: "fake" }
        : { outcome: "suggestion", elapsedMs: 10, status: 200, taskId: "fake", kind: item.kind, approvalSuggested: item.approval },
    }))),
  };
}

it("requires replicated live improvement across three time windows", () => {
  expect(recommendation([run(0)])).toHaveLength(1);
  expect(recommendation([run(0), run(1), run(2)])).toHaveLength(1);
  expect(recommendation([run(0), run(6), run(12, "mock")])).toHaveLength(1);
  const runs = [run(0), run(6), run(12)];
  expect(recommendation(runs)).toEqual([]);
  expect(renderReport(runs)).toMatch(/^# Recommend enabling Gemini shadow at 6s, pending explicit operator approval/);
});

it("counts an approval timeout as a miss even when task creation succeeds", () => {
  const current = run(0);
  const baseline = current.trials.filter(trial => trial.timeoutMs === 3000);
  expect(summarize(baseline)).toMatchObject({
    approvalCases: 6, approvalAnswered: 5, approvalCovered: 5, approvalMisses: 1, taskCreated: 18,
  });
  const candidate = current.trials.find(trial => trial.timeoutMs === 6000 && trial.caseId === "pilot-04")!;
  candidate.result = { outcome: "http_error", status: 503, taskId: "fake", elapsedMs: 2 };
  const report = renderReport([current, run(6), run(12), run(18)]);
  expect(report).toMatch(/^# Insufficient evidence/);
  expect(report).toContain("6s approval misses: 1");
  expect(report).toContain("http_error_503: 1");
});

it("requires independently paced v2 evidence across both arms", () => {
  const v1 = [run(0), run(6), run(12)];
  expect(recommendation(v1, pacedExperiment)).toHaveLength(1);
  const v2 = v1.map(item => ({
    ...item, experiment: pacedExperiment,
    requestOffsetsMs: Array.from({ length: maxRequests }, (_, index) => index * 6000),
  }));
  expect(recommendation(v2, pacedExperiment)).toEqual([]);
  v2[0]!.requestOffsetsMs[1] = 5999;
  expect(recommendation(v2, pacedExperiment)).toContain("run-0: need recorded request starts at least 6s apart.");
});

it("does not score six-second spacing in a twenty-second scheduled experiment", () => {
  const protocol = scheduledExperiment("gemini-fake", { serviceTimeoutSeconds: 1200 });
  const item = { ...run(0), experiment: protocol, requestOffsetsMs: Array.from({ length: 36 }, (_, i) => i * 6000) };
  expect(recommendation([item], protocol)).toContain("run-0: need recorded request starts at least 20s apart.");
});

it("honors provider hints and allows a full Pacific quota day for daily throttling", () => {
  const item = run(0);
  const trial = item.trials[0]!;
  trial.result = { outcome: "http_error", status: 429, elapsedMs: 5, taskId: "fake" };
  const delay = () => Date.parse(retryAfter([item])!) - Date.parse(item.finishedAt);
  trial.quota = { limit: "requests_per_minute", retryAfterSeconds: 30000, retryDelaySeconds: 40000 };
  expect(delay()).toBeGreaterThanOrEqual(40_000_000);
  trial.quota = { limit: "requests_per_day" };
  expect(delay()).toBeGreaterThanOrEqual(25 * 3600_000);
  expect(retryAfter(Array(6).fill(item))).toBe(retryAfter(Array(5).fill(item)));
});
