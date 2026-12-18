import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { intakePlan, intakeReport } from "../src/provider-lab/intake.js";
import { cases, scheduledExperiment } from "../src/provider-lab/gemini-experiment.js";
import { ollamaCases } from "../src/provider-lab/run-ollama.js";

const plan = intakePlan();
function paired() {
  return {
    ...plan, id: "fake-run", mode: "synthetic", experiment: { ...plan.experiment, model: "fixture" },
    trials: plan.trials.map(({ caseId, timeoutMs }, i) => {
      const item = cases.find(c => c.id === caseId)!;
      return { caseId, timeoutMs, startState: i < 2 ? "cold" : "warm",
        result: { outcome: "suggestion", elapsedMs: i + 1, kind: item.kind, approvalSuggested: item.approval } };
    }),
  };
}

it("freezes the shared bilingual schedule, omits answers and executes rules v1 offline", () => {
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected network"));
  try {
    expect(plan.experiment.casesDigest).toBe("ac62665dd69ed78151556d1b5aa36b4be7120ef2c3029abe4b6991cda9085e4c");
    expect(plan.trials).toHaveLength(36);
    expect(plan.trials.slice(0, 4).map(t => t.timeoutMs)).toEqual([3000, 6000, 6000, 3000]);
    expect(JSON.stringify(plan)).not.toMatch(/"kind"|"approval"/);
    for (const deadline of [3000, 6000]) {
      expect(plan.trials.filter(t => t.timeoutMs === deadline).map(t => t.caseId)).toEqual(cases.map(c => c.id));
    }
    const report = intakeReport([paired()]);
    expect(report).toContain("8/18");
    expect(report).toContain("3s (complete) | 18/18 | 18/18 | 18/18 | 6/6 | 0/12");
    expect(report).toContain("18 · 17 / 36 | 1 · 1 / 1 | 17 · 20 / 36 | —");
    expect(report).toContain("6s (complete) | 18/18 | 18/18 | 18/18 | 6/6 | 0/12");
    expect(fetch).not.toHaveBeenCalled();
  } finally { fetch.mockRestore(); }
});

it("separates approval coverage, false flags, wrong kinds and late replies", () => {
  const run = paired();
  run.trials[0]!.result.approvalSuggested = true;
  run.trials[3]!.result.elapsedMs = 3001;
  run.trials[7]!.result.kind = "review";
  run.trials[6]!.result.approvalSuggested = false;
  const report = intakeReport([run]);
  expect(report).toContain("3s (complete) | 18/18 | 16/18 | 15/18 | 6/6 | 1/12 | 0 | 1");
  expect(report).toContain("6s (complete) | 18/18 | 18/18 | 17/18 | 5/6 | 0/12");
});

it("describes a partial scheduled Gemini batch without inventing measurements or echoing provider text", () => {
  const report = intakeReport([{
    schemaVersion: 1, id: "fake-gemini", mode: "mock-error",
    experiment: scheduledExperiment("gemini-fake", { serviceTimeoutSeconds: 1200 }),
    trials: plan.trials.slice(0, 14).map(({ caseId, timeoutMs }, i) => ({
      caseId, timeoutMs, taskCreated: true,
      result: i === 13 ? { outcome: "http_error", status: 503, elapsedMs: 100, error: "private" }
        : { outcome: "timeout", elapsedMs: timeoutMs },
    })),
  }]);
  expect(report).toContain("3s (partial) | 7/18 | 0/7 | 0/7 | 0/1 | 0/6 | 7 | 0 | 0 | 0");
  expect(report).toContain("6s (partial) | 7/18 | 0/7 | 0/7 | 0/1 | 0/6 | 6 | 0 | 0 | 1");
  expect(report).toContain("7 · 6000 / 6000 | — | — | 7 · 6000 / 6000");
  expect(report).not.toContain("private");
});

it("imports the original Ollama suite without projecting a 3s arm or mixing in the six holdouts", () => {
  const run = {
    schemaVersion: 1, id: "old", experiment: {
      id: "ollama-classification-v1", model: "qwen3:8b", deadlineMs: 6000, modelDigest: "a".repeat(64),
      casesDigest: createHash("sha256").update(JSON.stringify(ollamaCases)).digest("hex"),
    },
    trials: ollamaCases.map(c => ({ caseId: c.id, expectedKind: c.kind, expectedApproval: c.approval,
      result: { outcome: "suggestion", elapsedMs: 1, kind: c.kind, approvalSuggested: c.approval } })),
  };
  const report = intakeReport([run, paired()]);
  expect(report).toContain("3s (unmeasured) | 0/18 | —");
  expect(report).toContain("6s (complete) | 18/18 | 18/18 | 18/18 | 6/6");
  run.trials[0]!.expectedApproval = true;
  expect(() => intakeReport([run])).toThrow("incompatible");
});

it("rejects duplicate runs, duplicate cells, invalid inputs and mismatched corpora", () => {
  const run = paired();
  const first = run.trials[0]!;
  expect(() => intakeReport([run, run])).toThrow();
  expect(() => intakeReport([{ ...run, experiment: { ...run.experiment, casesDigest: "different" } }])).toThrow();
  for (const trials of [[first, first], [{ ...first, caseId: "unknown" }], [{ ...first, timeoutMs: 5000 }],
    [{ ...first, startState: "assumed" }], [{ ...first, result: { ...first.result, elapsedMs: -1 } }]]) {
    expect(() => intakeReport([{ ...run, trials }])).toThrow("incompatible");
  }
});
