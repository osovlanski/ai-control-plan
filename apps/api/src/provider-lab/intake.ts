import { createHash } from "node:crypto";
import { classifyTaskV1, TASK_KINDS, type TaskKind } from "@agent-plane/core";
import { cases, experiment, maxRequests, pacedExperiment, scheduledExperiment, timeouts, type Timeout } from "./gemini-experiment.js";
import { ollamaCases } from "./run-ollama.js";
import { scheduledV2 } from "./scheduled-retry.js";

const suite = "intake-paired-v1";
const geminiIds = [experiment.id, pacedExperiment.id, scheduledExperiment("gemini").id, scheduledV2];
const ollamaDigest = createHash("sha256").update(JSON.stringify(ollamaCases)).digest("hex");

// Same alternating order as the paired Gemini runner. Never expose answer
// keys in the plan consumed by a future collector.
export function intakePlan() {
  return {
    schemaVersion: 1, experiment: { id: suite, casesDigest: experiment.casesDigest },
    trials: cases.flatMap(({ id: caseId, goal }, index) =>
      (index % 2 ? [...timeouts].reverse() : timeouts).map(timeoutMs => ({ caseId, goal, timeoutMs }))),
  };
}

type State = "cold" | "warm" | "unknown";
interface Sample {
  item: typeof cases[number];
  deadline: Timeout;
  state: State;
  elapsed?: number;
  kind?: TaskKind;
  approval?: boolean;
  outcome: string;
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Invalid or incompatible intake evidence.");
}
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function name(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,95}$/.test(value);
}

const outcomes = new Set(["suggestion", "timeout", "http_error", "invalid_response", "connection_error",
  "shutdown", "skipped", "missing_observation", "task_error", "ineligible"]);

function readEvidence(input: unknown) {
  check(record(input) && input.schemaVersion === 1 && name(input.id) && record(input.experiment)
    && Array.isArray(input.trials) && input.trials.length <= maxRequests);
  const exp = input.experiment;
  check(name(exp.model) && name(exp.id));
  const legacy = exp.id === "ollama-classification-v1";
  const paired = exp.id === suite;
  if (legacy) {
    check(exp.casesDigest === ollamaDigest && exp.deadlineMs === 6000 && input.mode === undefined
      && typeof exp.modelDigest === "string" && /^[a-f0-9]{64}$/.test(exp.modelDigest));
  } else {
    check(exp.casesDigest === experiment.casesDigest);
    if (paired) check(input.mode === "live" || input.mode === "synthetic");
    else check(geminiIds.includes(exp.id) && exp.provider === "gemini" &&
      (input.mode === "live" || input.mode === "mock" || input.mode === "mock-error"));
  }
  const seen = new Set<string>();
  const samples: Sample[] = [];
  for (const trial of input.trials) {
    check(record(trial) && record(trial.result));
    const deadline = legacy ? 6000 : trial.timeoutMs;
    check(deadline === 3000 || deadline === 6000);
    const item = (legacy ? ollamaCases : cases).find(c => c.id === trial.caseId);
    check(item);
    const key = `${item.id}/${deadline}`;
    check(!seen.has(key));
    seen.add(key);
    if (legacy) {
      check(trial.expectedKind === item.kind && trial.expectedApproval === item.approval && trial.timeoutMs === undefined);
      if (!cases.some(c => c.id === item.id)) continue;
    }
    const { outcome, elapsedMs, kind, approvalSuggested } = trial.result;
    check(typeof outcome === "string" && outcomes.has(outcome));
    check(elapsedMs === undefined || (typeof elapsedMs === "number" && Number.isFinite(elapsedMs) && elapsedMs >= 0));
    const state = paired ? trial.startState : "unknown";
    check(state === "cold" || state === "warm" || state === "unknown");
    const sample: Sample = { item, deadline, state, elapsed: elapsedMs, outcome };
    if (outcome === "http_error" && (trial.result.status === 429 || trial.result.status === 503)) {
      sample.outcome = String(trial.result.status);
    }
    if (outcome === "suggestion") {
      const label = TASK_KINDS.find(k => k === kind);
      check(label && typeof approvalSuggested === "boolean" && elapsedMs !== undefined);
      if (!legacy && !paired) check(trial.taskCreated === true);
      if (elapsedMs > deadline) sample.outcome = "late";
      else {
        sample.kind = label;
        sample.approval = approvalSuggested;
      }
    }
    samples.push(sample);
  }
  const mode = legacy ? "legacy 6s" : input.mode;
  if (exp.modelDigest !== undefined) check(typeof exp.modelDigest === "string" && /^[a-f0-9]{64}$/.test(exp.modelDigest));
  return { id: input.id, model: exp.model, protocol: exp.id, mode, samples, digest: exp.modelDigest };
}

function latency(samples: Sample[]) {
  const times = samples.flatMap(s => s.elapsed === undefined ? [] : [s.elapsed]).sort((a, b) => a - b);
  const percentile = (q: number) => times[Math.ceil(q * times.length) - 1];
  return times.length ? `${times.length} · ${percentile(.5)} / ${percentile(.95)}` : "—";
}

function score(samples: Sample[]) {
  const required = samples.filter(s => s.item.approval);
  const correct = samples.filter(s => s.kind === s.item.kind);
  const count = (outcome: string) => samples.filter(s => s.outcome === outcome).length;
  const ratio = (n: number, d = samples.length) => d ? `${n}/${d}` : "—";
  return [
    ratio(samples.length, cases.length), ratio(correct.length),
    ratio(correct.filter(s => s.approval === s.item.approval).length),
    ratio(required.filter(s => s.approval === true).length, required.length),
    ratio(samples.filter(s => !s.item.approval && s.approval === true).length, samples.length - required.length),
    count("timeout"), count("late"), count("429"), count("503"), count("http_error"),
    latency(samples), ...(["cold", "warm", "unknown"] as const).map(state => latency(samples.filter(s => s.state === state))),
  ];
}

export function intakeReport(inputs: unknown[]) {
  const runs = inputs.map(readEvidence);
  check(new Set(runs.map(r => r.id)).size === runs.length);
  const baseline = cases.filter(c => classifyTaskV1(c.goal) === c.kind).length;
  const lines = [
    "# Intake classification · offline comparison", "",
    `Rules v1 matched **${baseline}/${cases.length}** task kinds at both deadlines. Rules v1 makes no approval suggestion.`, "",
    "Scores use attempted shared cases. A missing or late answer earns no credit. Approval coverage counts required flags independently of kind. False flags use approval-free cases.",
    "Latency cells show timed observations · p50 / p95 in ms, including failures. Unknown means no verified start state. Dashes mean unmeasured.", "",
    "Partial, legacy and synthetic results are diagnostic only. This report makes no routing or promotion decision.", "",
  ];
  for (const run of runs) {
    lines.push(`## ${run.model} · ${run.protocol} · ${run.mode}`, "", `Run \`${run.id}\``, "",
      ...(run.digest ? [`Model SHA-256 \`${run.digest}\``, ""] : []),
      "| Deadline | Attempted | Kind | Both | Approval coverage | False flags | Timeouts | Late | 429 | 503 | Other HTTP | All | Cold | Warm | Unknown |",
      "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|");
    for (const deadline of timeouts) {
      const arm = run.samples.filter(s => s.deadline === deadline);
      const label = !arm.length ? "unmeasured" : arm.length < cases.length ? "partial" : "complete";
      lines.push(`| ${deadline / 1000}s (${label}) | ${score(arm).join(" | ")} |`);
    }
    lines.push("");
  }
  return lines.join("\n");
}
