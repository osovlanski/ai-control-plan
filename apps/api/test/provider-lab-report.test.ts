import { expect, it } from "vitest";
import { cases, experiment, maxRequests, pacedExperiment, timeouts } from "../src/provider-lab/gemini-experiment.js";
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
