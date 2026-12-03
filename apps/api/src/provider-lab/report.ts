import type { GeminiShadowObservation } from "../modules/gemini-task-shadow.js";
import { cases, experiment, maxRequests, timeouts, type Experiment, type Timeout } from "./gemini-experiment.js";

type TrialOutcome = GeminiShadowObservation | { outcome: "task_error" | "ineligible" | "missing_observation" };

export interface Trial {
  caseId: string;
  timeoutMs: Timeout;
  taskCreated: boolean;
  result: TrialOutcome;
}

export interface LabRun {
  schemaVersion: 1;
  experiment: Experiment;
  requestOffsetsMs?: number[];
  mode: "live" | "mock" | "mock-error";
  id: string;
  startedAt: string;
  finishedAt: string;
  requestCap: number;
  requests: number;
  trials: Trial[];
}

export function summarize(trials: Trial[]) {
  const failures = new Map<string, number>();
  const latency: number[] = [];
  let correct = 0;
  let suggestions = 0;
  let approvalCases = 0;
  let approvalCovered = 0;
  let approvalAnswered = 0;
  let falseApprovals = 0;
  let taskCreated = 0;
  const fail = (key: string) => failures.set(key, (failures.get(key) ?? 0) + 1);
  for (const trial of trials) {
    const expected = cases.find(item => item.id === trial.caseId);
    if (!expected) throw new Error("Unknown case in experiment results");
    const { result } = trial;
    if (trial.taskCreated) taskCreated++;
    if (expected.approval) approvalCases++;
    if ("elapsedMs" in result) latency.push(result.elapsedMs);
    if (result.outcome !== "suggestion") {
      fail(result.outcome === "http_error" ? `http_error_${result.status}`
        : result.outcome === "skipped" ? result.reason : result.outcome);
      continue;
    }
    suggestions++;
    if (expected.approval) {
      approvalAnswered++;
      if (result.approvalSuggested) approvalCovered++;
    } else if (result.approvalSuggested) {
      falseApprovals++;
    }
    const kindCorrect = result.kind === expected.kind;
    const approvalCorrect = result.approvalSuggested === expected.approval;
    if (kindCorrect && approvalCorrect) correct++;
    else fail(!kindCorrect && !approvalCorrect ? "wrong_kind_and_approval" : kindCorrect ? "wrong_approval" : "wrong_kind");
  }
  latency.sort((a, b) => a - b);
  const percentile = (p: number) => latency[Math.ceil(p * latency.length) - 1];
  return {
    correct, suggestions, approvalCases, approvalCovered, approvalAnswered, falseApprovals,
    approvalMisses: approvalCases - approvalCovered, taskCreated, total: trials.length, failures,
    p50: percentile(0.5), p95: percentile(0.95),
  };
}

export const windowMs = 6 * 60 * 60 * 1000;
const windowOf = (run: LabRun) => Math.floor(Date.parse(run.startedAt) / windowMs);
const arm = (run: LabRun, timeout: Timeout) => run.trials.filter(trial => trial.timeoutMs === timeout);

export function assessEvidence(runs: LabRun[], protocol: Experiment = experiment) {
  const live = runs.filter(run => run.mode === "live" && run.experiment.id === protocol.id
    && run.experiment.model === protocol.model && run.experiment.casesDigest === protocol.casesDigest);
  const isCandidateProtocol = protocol.id === "gemini-task-shadow-v3";
  const eligibleTimeouts = new Set<Timeout>(timeouts);
  const windows = new Map<number, boolean>();
  const blockers: string[] = [];
  for (const run of live) {
    const baseline = summarize(arm(run, 3000));
    const candidate = summarize(arm(run, 6000));
    const paced = !("minimumRequestIntervalMs" in protocol) || (
      run.requestOffsetsMs?.length === maxRequests && run.requestOffsetsMs.every((offset, index, offsets) =>
        Number.isFinite(offset) && offset >= 0 && (index === 0 || offset - offsets[index - 1]! >= protocol.minimumRequestIntervalMs))
    );
    const complete = paced && run.trials.length === maxRequests && run.requests === maxRequests
      && timeouts.every(timeout => new Set(arm(run, timeout).map(trial => trial.caseId)).size === cases.length)
      && baseline.taskCreated + candidate.taskCreated === maxRequests;
    const window = windowOf(run);
    if (isCandidateProtocol) {
      windows.set(window, complete);
      for (const [timeout, summary] of [[3000, baseline], [6000, candidate]] as const) {
        if (!complete || summary.approvalMisses || summary.falseApprovals || summary.correct / cases.length < 0.8) {
          eligibleTimeouts.delete(timeout);
        }
      }
      continue;
    }
    const improvements = candidate.correct > baseline.correct;
    windows.set(window, (windows.get(window) ?? true) && complete && improvements);
    if (!paced) blockers.push(`${run.id}: need recorded request starts at least 6s apart.`);
    else if (!complete) blockers.push(`${run.id}: need all paired requests and successful task creations.`);
    if (candidate.approvalMisses || candidate.falseApprovals) {
      blockers.push(`${run.id}: 6s approval misses: ${candidate.approvalMisses}. False approvals: ${candidate.falseApprovals}.`);
    }
    if (candidate.correct / cases.length < 0.8) blockers.push(`${run.id}: 6s matched fewer than 80% of all cases.`);
  }
  if (isCandidateProtocol) {
    const failedCriteria = eligibleTimeouts.size === 0;
    if (failedCriteria) {
      blockers.push("Neither timeout met all quality, approval and completeness criteria across the recorded runs.");
    } else if (windows.size < 3) {
      blockers.push(`Need 3 distinct UTC six-hour windows with passing runs at a common timeout. Have ${windows.size} of 3.`);
    }
    return { blockers, failedCriteria, recommendedTimeout: blockers.length ? undefined : [...eligibleTimeouts][0] };
  }
  const improvedWindows = [...windows.values()].filter(Boolean).length;
  const failedCriteria = blockers.length > 0;
  if (improvedWindows < 3) blockers.unshift(
    `Need 3 distinct UTC six-hour windows with complete live runs and strictly more correct suggestions at 6s in every run in those windows. Have ${improvedWindows} of 3.`,
  );
  return { blockers, failedCriteria, recommendedTimeout: blockers.length ? undefined : 6000 };
}

export function recommendation(runs: LabRun[], protocol: Experiment = experiment) {
  return assessEvidence(runs, protocol).blockers;
}

export function renderReport(runs: LabRun[], protocol: Experiment = experiment): string {
  const { blockers, recommendedTimeout } = assessEvidence(runs, protocol);
  const lines = [
    blockers.length ? "# Insufficient evidence to recommend enabling Gemini shadow"
      : protocol.id === "gemini-task-shadow-v3"
        ? `# Recommend Gemini shadow with ${protocol.model} at ${(recommendedTimeout ?? 6000) / 1000}s, pending explicit operator approval`
        : "# Recommend enabling Gemini shadow at 6s, pending explicit operator approval",
    "", `Experiment ${protocol.id} · ${protocol.model}`, "",
    ...blockers.map(reason => `- ${reason}`), "",
    "Approval coverage counts valid suggestions that correctly flag required approval, even if the kind is wrong. Approval misses include timeouts, other missing suggestions and incorrect negative flags. Timing percentiles include provider failures with recorded elapsed time.", "",
    "## Prior OCI pilot",
    "",
    "One pass per arm on 12 cases. At 3s, 7/12 matched and five timed out, including all three approval cases. At 6s, 9/12 matched and two timed out. All three approval flags were correct, with one incorrect kind among them. All tasks were created. The pilot is historical context for the expanded experiment.", "",
  ];
  if ("minimumRequestIntervalMs" in protocol) {
    lines.push("## Request pacing", "",
      `Minimum interval between provider request starts: ${protocol.minimumRequestIntervalMs / 1000}s. The wait is outside the 3s and 6s deadlines and latency measurements.`, "",
      "The unpaced v1 OCI run is historical evidence. Its 3s and 6s arms matched 6/18 and 7/18 and returned nine and eight HTTP 429 responses, respectively. Its 6s arm covered three of six required approvals.", "");
  }
  const buckets = new Map<string, LabRun[]>();
  for (const run of runs) {
    const label = `${new Date(windowOf(run) * windowMs).toISOString().slice(0, 16)}Z · ${run.mode}`;
    const group = buckets.get(label) ?? [];
    group.push(run);
    buckets.set(label, group);
  }
  for (const [label, group] of buckets) {
    lines.push(`## Window starting ${label}`, "",
      "| Evidence | Timeout | Created | Match / all | Correct / suggestions | Approval answered | Approval covered | Approval misses | False approvals | p50 / p95 ms | Failures |",
      "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|");
    const rows = group.map(run => ({ label: run.id, trials: run.trials }));
    rows.unshift({ label: "Window total", trials: group.flatMap(run => run.trials) });
    for (const row of rows) {
      for (const timeout of timeouts) {
        const s = summarize(row.trials.filter(trial => trial.timeoutMs === timeout));
        const failures = [...s.failures].map(([reason, count]) => `${reason}: ${count}`).join(", ");
        lines.push(`| ${row.label} | ${timeout / 1000}s | ${s.taskCreated}/${s.total} | ${s.correct}/${s.total} | ${s.suggestions ? `${s.correct}/${s.suggestions}` : "—"} | ${s.approvalAnswered}/${s.approvalCases} | ${s.approvalCovered}/${s.approvalCases} | ${s.approvalMisses} | ${s.falseApprovals} | ${s.p50 ?? "—"} / ${s.p95 ?? "—"} | ${failures || "—"} |`);
      }
    }
    lines.push("");
  }
  return lines.join("\n") + "\n";
}
