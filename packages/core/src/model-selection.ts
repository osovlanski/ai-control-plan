import type { AssistantId } from "./ids.js";
import type { BenchmarkPrior, Freshness, Provenance } from "./model-catalog.js";
import type { TaskIntent } from "./scheduler.js";
import type { EffortPlan } from "./effort.js";
import { classifyTaskV1 } from "./task-classifier.js";

/**
 * K13 — conservative model selection (agentic-os-kernel-services §4.4.3).
 *
 * Pure kernel: classification, hard-filter arithmetic, blending and the
 * activation gate. Every number that reaches a score arrives with its own
 * provenance (I-M1) and nothing here fetches, queries or decides eligibility —
 * eligibility is decided by the filters the caller already ran and hands in.
 *
 * SHADOW IS THE DEFAULT AND THE ONLY MODE THAT SHIPS ENABLED. Nothing in this
 * file writes `ExecutionRequest.model` or `RunSpec.model`; CR-33 keeps
 * `ExecutionRequest.model` the single requested-selector authority, and a
 * recommendation only ever becomes one through an accepted routing decision.
 *
 * `mode: "applied"` is therefore a statement about execution, not about the
 * gate: it is written ONLY when this decision commits a selector that the
 * immutable execution request will actually carry (`applied`). An active gate
 * whose winner cannot be committed — no winner, a different assistant was
 * chosen, or the operator named a model — stays SHADOW and says why.
 */

/**
 * The three dimensions revision 1 can honestly score (§4.4.3). `coding` is the quality dimension: its prior is a
 * coding or a `general` benchmark (`qualityBenchmark`), and `prior.raw.metric` says which.
 */
export type TaskDimension = "coding" | "speed" | "cost";
export const TASK_DIMENSIONS: readonly TaskDimension[] = ["coding", "speed", "cost"] as const;

/**
 * Which benchmark (`raw.metric`) supplies the quality prior for one decision, given each candidate's attachable priors.
 * One answer for all of them, because scores on two benchmarks are not comparable. Coding work uses a coding benchmark
 * when it covers at least as many candidates as the general index. Other work, and coding work without that coverage,
 * uses the general index: a coding benchmark that scored a few of the candidates must not outvote one that scored all.
 */
export function qualityBenchmark(
  taskKind: string,
  candidates: ReadonlyArray<ReadonlyArray<Pick<BenchmarkPrior, "dimension" | "freshness" | "raw">>>,
): string | undefined {
  const widest = (dimension: BenchmarkPrior["dimension"]) => {
    const covered = new Map<string, number>();
    for (const priors of candidates) {
      const metrics = priors.filter((p) => p.dimension === dimension && p.freshness !== "expired").map((p) => p.raw.metric);
      for (const metric of new Set(metrics)) covered.set(metric, (covered.get(metric) ?? 0) + 1);
    }
    // Equal coverage is settled by name, so the same evidence always gives the same answer.
    return [...covered].sort(([a, n], [b, m]) => m - n || a.localeCompare(b))[0];
  };
  const coding = taskKind === "coding" ? widest("coding") : undefined;
  const general = widest("general");
  return (coding && coding[1] >= (general?.[1] ?? 0) ? coding : general)?.[0];
}

/**
 * `k_d` — the telemetry half-life: at `n = k` own telemetry and the prior weigh
 * the same. Coding needs more evidence than speed or cost because its metric is
 * a rate over noisier outcomes (§4.4.3).
 */
export const DIMENSION_K: Record<TaskDimension, number> = { coding: 10, speed: 5, cost: 5 };

/**
 * Execution-harness major version. Telemetry from two majors is not comparable
 * (the execution model itself changed), so a cohort never spans them. Bumped
 * deliberately, and NEVER backfilled onto rows recorded before it existed —
 * those rows simply never join a cohort, exactly like `model_resolved = unknown`.
 */
export const HARNESS_MAJOR = "1";

/** How the candidate's runtime selector was bound to a catalog model identity. */
export type CandidateIdentityBasis =
  /** The selector IS a catalog model id for this provider — no resolution needed. */
  | "catalog-exact"
  /**
   * This workspace's own runs prove the selector resolved to exactly one model:
   * the last {@link OBSERVED_RESOLUTION_RUNS} runs on this assistant that
   * requested it all report the same id, the newest within
   * {@link OBSERVED_RESOLUTION_FRESHNESS_DAYS} days (K13 A1, last-N agreement).
   */
  | "observed-resolution"
  /** Nothing proves what this selector resolves to. Priors may not attach. */
  | "unresolved";

/**
 * K13 A1 — N: how many most-recent provider-reported resolutions of a selector
 * must agree before an alias binds. Small enough for a personal plane, large
 * enough that one odd run cannot bind (docs/agentic-os-k13-alias-identity.md Q1).
 */
export const OBSERVED_RESOLUTION_RUNS = 3;
/** K13 A1 — F: the newest of those N runs must have started within this many days. */
export const OBSERVED_RESOLUTION_FRESHNESS_DAYS = 14;
/** Names the binding rule in the persisted identity, so a later rule change is auditable. */
export const OBSERVED_RESOLUTION_RULE = "last-n-agreement-v2";
/**
 * P1-5: the same last-N rule, applied to the effort the provider reported. A
 * candidate's effort is bound only when its last N runs (same N and F as
 * {@link OBSERVED_RESOLUTION_RULE}) all report one effort.
 */
export const OBSERVED_EFFORT_RULE = "last-n-effort-agreement-v1";

/**
 * P1-5: the effort a candidate runs at, as far as this workspace's own runs
 * prove it. `unknown` is a valid, common answer: the candidate then joins only
 * the `unknown`-effort cohort and no effort-tagged prior attaches to it.
 */
export interface CandidateEffort {
  /** `planned-effort` (API 2.56): the plane hands this run its planned level at launch, so past runs need not agree. */
  basis: "observed-effort" | "planned-effort" | "unknown";
  /** The bound level, or `unknown` (`EFFORT_UNKNOWN`). */
  value: string;
  evidence: string;
  observation?: {
    rule: typeof OBSERVED_EFFORT_RULE;
    requiredRuns: number;
    freshnessDays: number;
    runsExamined: number;
    /** Distinct reported efforts among the examined runs, sorted; `unknown` for a run that reported none. */
    reportedEfforts: string[];
    newestObservedAt?: string;
  };
}

/**
 * What the last-N rule looked at, persisted with the identity whether it bound
 * or refused, so an audit can see why. Present only when the selector is not a
 * catalog id and the plane looked at its own runs.
 */
export interface IdentityObservation {
  rule: typeof OBSERVED_RESOLUTION_RULE;
  /** N — agreeing runs required. */
  requiredRuns: number;
  /** F — the newest examined run must be at most this old. */
  freshnessDays: number;
  /** Runs examined: the newest ≤ N on this assistant requesting this selector with a reported resolution. */
  runsExamined: number;
  /** Distinct provider-reported ids among the examined runs, sorted. */
  resolvedIds: string[];
  /** `started_at` of the newest examined run. */
  newestObservedAt?: string;
  /** Distinct CLI versions of the examined runs (`runs.harness_cli_version`, else their `run.started` payload), sorted. Empty = none reported. */
  cliVersions: string[];
}

/**
 * The K13 candidate identity contract (§1 of the K13 brief).
 *
 * A candidate is `assistant + runtime model selector`. A benchmark prior may
 * attach ONLY when that pair is bound to a catalog identity by proof — an exact
 * provider-scoped model id, or this workspace's own provider-reported
 * resolutions. An alias table is NOT proof: `opus` is a moving CLI alias, and
 * resolving it against today's catalog is exactly what I-M5 forbids. Unbound is
 * a valid, common state; it yields `priorMissing`, never a guess.
 */
export interface CandidateIdentity {
  basis: CandidateIdentityBasis;
  /** `provider:modelId`, present only when `basis !== "unresolved"`. */
  resolvedModelKey?: string;
  /** Human-readable proof, persisted in the explanation. */
  evidence: string;
  /** The own-run observation behind an `observed-resolution` binding, or behind its refusal. */
  observation?: IdentityObservation;
  /**
   * Execution configuration in force for this candidate (reasoning effort,
   * sandbox mode…). A prior benchmarked at a different configuration is not
   * evidence about this candidate, so any non-empty settings block prior
   * attachment unless the prior declares the same configuration.
   */
  executionSettings?: Record<string, string | number | boolean>;
  /**
   * P1-5: the provider-reported effort this candidate's runs are bound to, and
   * so the effort its telemetry cohort and any effort-tagged prior must match.
   * Absent on records written before P1-5.
   */
  effort?: CandidateEffort;
}

/** One prior offered to a dimension, with everything needed to audit it (I-M1). */
export interface DimensionPrior {
  value: number;
  normalizationVersion: string;
  provenance: Provenance;
  freshness: Freshness;
  /** The untouched source measurement behind `value`. */
  raw?: { metric: string; value: number; unit: string };
}

/** One own-telemetry measurement for a dimension, with its cohort size. */
export interface DimensionTelemetry {
  value: number;
  /** Cohort size — runs with the same assistant, resolved model, effort, task kind and harness major, in-window. */
  n: number;
  /** The exact metric this number is, so it is never mistaken for the prior's. */
  metric: string;
  cohort: TelemetryCohortKey;
}

export interface TelemetryCohortKey {
  resolvedModelKey: string;
  /**
   * P1-5: the assistant the runs went through. One model served through two
   * assistants is two cohorts. Absent on records written before P1-5.
   */
  assistantId?: string;
  /**
   * P1-5: the provider-reported effort of every run in the cohort, or
   * `unknown` for runs that reported none. Absent on records written before P1-5.
   */
  effort?: string;
  taskKind: string;
  harnessMajor: string;
  windowDays: number;
}

/** What the caller offers per candidate per dimension, before any blending. */
export interface DimensionEvidence {
  /** Every prior row the caller found, including expired and mismatched ones. */
  priors: DimensionPrior[];
  telemetry?: DimensionTelemetry;
  /**
   * Set when own runs EXIST but cannot produce this dimension's canonical
   * metric — a coding cohort with no test evidence, say. It names the missing
   * factors so the record says why the prior is carrying the dimension alone,
   * instead of a partial product masquerading as the canonical metric.
   */
  telemetryWithheld?: string;
}

export interface ModelCandidateInput {
  assistantId: AssistantId;
  provider: string;
  /** The runtime model selector, exactly as the assistant advertises it. */
  selector: string;
  identity: CandidateIdentity;
  /**
   * Named hard-filter failures. Non-empty = ineligible, full stop: no score is
   * computed and no benchmark number can resurrect it (I-M2).
   */
  filterFailures: string[];
  /**
   * Named observations that are NOT exclusions — an unknown context window when
   * the task declared no minimum, for instance. Advisory by §4.4.3: recorded and
   * shown, never used to exclude.
   */
  advisories: string[];
  evidence: Partial<Record<TaskDimension, DimensionEvidence>>;
}

export interface TaskClassification {
  /** Weights over the three dimensions, summing to 1. */
  weights: Record<TaskDimension, number>;
  /** The deterministic signals that produced them, in match order. */
  signals: string[];
  taskKind: string;
}

/** Per-dimension arithmetic, fully reconstructible from what is persisted. */
export interface DimensionScore {
  dimension: TaskDimension;
  k: number;
  n: number;
  weight: number;
  telemetry?: { value: number; metric: string; cohort: TelemetryCohortKey };
  prior?: {
    value: number;
    normalizationVersion: string;
    source: string;
    tier: string;
    observedAt: string;
    benchmarkRelease?: string;
    benchmarkPublishedAt?: string;
    freshness: Freshness;
    raw?: { metric: string; value: number; unit: string };
    /** Why this row won among several. */
    selectedBecause: string;
  };
  /** Prior rows the caller offered that selection refused, and why. */
  excludedPriors: Array<{ source: string; reason: string }>;
  /** Own runs exist but the canonical metric is unavailable — which factors are missing. */
  telemetryWithheld?: string;
  /** `w·telemetry + (1−w)·prior`, or `w·telemetry` with no prior. */
  score?: number;
  /** Set when the dimension could not produce a number at all. */
  missing?: string;
}

export interface CandidateScore {
  assistantId: AssistantId;
  selector: string;
  /** `assistant/selector` — how the recommendation is named to a human. */
  label: string;
  identity: CandidateIdentity;
  eligible: boolean;
  filterFailures: string[];
  advisories: string[];
  dimensions: DimensionScore[];
  /** Weighted mean over the dimensions that actually contributed. Absent = no evidence. */
  total?: number;
  /** Sum of the classification weights of the contributing dimensions. */
  evidenceCoverage: number;
}

export interface ModelRecommendation {
  schemaVersion: 2;
  /**
   * `applied` ⇔ `applied` below is present ⇔ the execution request built from
   * this decision carries that selector. Never a synonym for "the gate passed".
   */
  mode: "shadow" | "applied";
  classification: TaskClassification;
  candidates: CandidateScore[];
  /** `assistant/selector` of the winner. Absent when nothing could be scored. */
  recommended?: string;
  /** Why the winner won, or why there is none. */
  reason: string;
  tieBreaker?: string;
  /** Dimensions with no usable evidence for any candidate. */
  missingEvidence: string[];
  /** Present when the operator named a model: intent, applied as a filter. */
  userOverride?: { selector: string; assistantId?: string; satisfied: boolean; detail: string };
  /** Why this is shadow — every gate, so "why not active" is readable. */
  activation: ActivationGateResult;
  /**
   * The selector THIS decision commits. Present only in `applied` mode, and the
   * routing decision is its durable home: request materialization projects it
   * into `ExecutionRequest.model`, which the existing bridge copies into
   * `RunSpec.model`. Nothing else may write either (CR-33).
   */
  applied?: { assistantId: AssistantId; selector: string; label: string };
  /**
   * What the execution path will request for this decision and who decided it,
   * recorded so an audit can read the outcome — unchanged, the operator's
   * model, or K13's — from the record alone.
   */
  execution: {
    authority: "ExecutionRequest.model";
    requestedModelSelector?: string;
    decidedBy: "unchanged" | "operator-override" | "k13-recommendation";
    detail: string;
  };
  /**
   * P1-5: the effort the task's routing profile would choose on each
   * assistant. Shadow only: no adapter is handed it. Absent on records written
   * before P1-5.
   */
  effortPlan?: EffortPlan;
}

/** The recommendation is advisory only when the decision was made in shadow mode. */
export function shadowModelSuggestion(recommendation?: ModelRecommendation): string | undefined {
  return recommendation?.mode === "shadow" ? recommendation.recommended : undefined;
}

// --- classification ---------------------------------------------------------

/**
 * Base weights per routing profile. The profile is the operator's own standing
 * statement about what matters, so it is the starting point; goal text only
 * nudges it.
 */
const PROFILE_WEIGHTS: Record<string, Record<TaskDimension, number>> = {
  auto: { coding: 0.5, speed: 0.25, cost: 0.25 },
  "best-quality": { coding: 0.8, speed: 0.1, cost: 0.1 },
  fastest: { coding: 0.25, speed: 0.6, cost: 0.15 },
  "lowest-tokens": { coding: 0.25, speed: 0.15, cost: 0.6 },
  "preserve-quota": { coding: 0.3, speed: 0.15, cost: 0.55 },
};

/**
 * Deterministic goal/constraint signals. Fixed patterns, fixed increments,
 * evaluated in this order — no LLM call, no scoring model, no I/O, and the same
 * text always produces the same weights (§2 of the K13 brief).
 */
const SIGNALS: Array<{ name: string; test: RegExp; add: Partial<Record<TaskDimension, number>> }> = [
  { name: "coding verbs", test: /\b(fix|implement|refactor|bug|patch|migrate|build|compile|test)\b/, add: { coding: 0.2 } },
  { name: "review verbs", test: /\b(review|audit|critique)\b/, add: { coding: 0.1 } },
  { name: "urgency", test: /\b(urgent|urgently|asap|quick|quickly|fast|immediate|immediately)\b/, add: { speed: 0.2 } },
  { name: "cost sensitivity", test: /\b(cheap|cheapest|budget|cost|inexpensive|token[- ]efficient)\b/, add: { cost: 0.2 } },
  { name: "quota sensitivity", test: /\b(quota|headroom|preserve)\b/, add: { cost: 0.1 } },
];

/**
 * Deterministic, cheap and explainable task classification over the three K13
 * dimensions. Pure function of the durable intent — same intent, same weights,
 * forever, with the matched signals persisted alongside them.
 */
export function classifyTask(intent: Pick<TaskIntent, "goal" | "profile" | "constraints" | "planPart">): TaskClassification {
  const base = PROFILE_WEIGHTS[intent.profile] ?? PROFILE_WEIGHTS.auto!;
  const weights: Record<TaskDimension, number> = { ...base };
  const signals = [`profile:${intent.profile}`];
  const text = [intent.goal, ...(intent.planPart ? [] : intent.constraints ?? [])].join(" ").toLowerCase();

  for (const signal of SIGNALS) {
    if (!signal.test.test(text)) continue;
    signals.push(signal.name);
    for (const [dimension, add] of Object.entries(signal.add)) {
      weights[dimension as TaskDimension] += add;
    }
  }

  const total = TASK_DIMENSIONS.reduce((sum, d) => sum + weights[d], 0);
  for (const d of TASK_DIMENSIONS) weights[d] = weights[d] / total;
  // The cohort key's task kind: the SAME function assistant-level telemetry
  // uses, so a K13 cohort and an assistant score never disagree about what kind
  // of work a task was (I-M4's rule, applied to task filtering).
  return { weights, signals, taskKind: classifyTaskV1(intent.goal) };
}

// --- blending ---------------------------------------------------------------

/**
 * `w(n) = n / (n + k)` — monotone in `n`, NOT in time: the window rolls, so `n`
 * and therefore `w` can fall (§4.4.3, "what the rule does not guarantee").
 */
export function telemetryWeight(n: number, k: number): number {
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n / (n + k);
}

/** Prior sources in pinned precedence order. A quality prior from another source is offered only when
 * `qualityBenchmark` picked that benchmark for every candidate. */
export const PRIMARY_PRIOR_SOURCE: Record<TaskDimension, string> = {
  coding: "external:artificial-analysis",
  speed: "external:artificial-analysis",
  // Cost's prior is K7 price evidence, never an external benchmark's pricing (§4, K13 brief).
  cost: "k7:price-evidence",
};

/**
 * Choose the one prior row a dimension may use.
 *
 * Order: expired rows are dropped (visible, never selected); rows whose
 * `normalizationVersion` disagrees with the pinned primary source's are dropped
 * (never mixed); the pinned primary source wins over any other; within a source
 * the tie breaks on `benchmark.publishedAt` then `observedAt`, descending and
 * deterministically.
 */
export function selectPrior(
  dimension: TaskDimension,
  priors: DimensionPrior[],
): { chosen?: DimensionPrior; reason: string; excluded: Array<{ source: string; reason: string }> } {
  const excluded: Array<{ source: string; reason: string }> = [];
  const live = priors.filter((p) => {
    if (p.freshness === "expired") {
      excluded.push({ source: String(p.provenance.source), reason: "expired external evidence is shown but never selected" });
      return false;
    }
    return true;
  });
  if (live.length === 0) return { reason: "no usable prior", excluded };

  const primary = PRIMARY_PRIOR_SOURCE[dimension];
  const preferred = live.filter((p) => p.provenance.source === primary);
  const pool = preferred.length > 0 ? preferred : live;
  for (const p of live) {
    if (!pool.includes(p)) {
      excluded.push({ source: String(p.provenance.source), reason: `not the pinned primary source for ${dimension} (${primary})` });
    }
  }

  // Never mix normalization versions: the pool's newest row pins the version,
  // and anything normalized differently is excluded rather than rescaled.
  const ordered = [...pool].sort(comparePriors);
  const pinnedVersion = ordered[0]!.normalizationVersion;
  const compatible: DimensionPrior[] = [];
  for (const p of ordered) {
    if (p.normalizationVersion === pinnedVersion) compatible.push(p);
    else {
      excluded.push({
        source: String(p.provenance.source),
        reason: `normalizationVersion ${p.normalizationVersion} cannot be mixed with ${pinnedVersion}`,
      });
    }
  }

  const chosen = compatible[0]!;
  const sameSource = compatible.filter((p) => p.provenance.source === chosen.provenance.source).length;
  const reason =
    preferred.length > 0 && pool === preferred
      ? sameSource > 1
        ? `pinned primary source ${primary}; newest by benchmark publishedAt then observedAt`
        : `pinned primary source ${primary}`
      : `only source available; newest by benchmark publishedAt then observedAt`;
  return { chosen, reason, excluded };
}

/** Deterministic total order: publishedAt desc, then observedAt desc, then source. */
function comparePriors(a: DimensionPrior, b: DimensionPrior): number {
  const ap = a.provenance.benchmark?.publishedAt ?? "";
  const bp = b.provenance.benchmark?.publishedAt ?? "";
  if (ap !== bp) return bp.localeCompare(ap);
  if (a.provenance.observedAt !== b.provenance.observedAt) {
    return b.provenance.observedAt.localeCompare(a.provenance.observedAt);
  }
  return String(a.provenance.source).localeCompare(String(b.provenance.source));
}

/**
 * `score_d = w(n_d)·telemetry_d + (1 − w(n_d))·prior_d`.
 *
 * With no prior the dimension contributes `telemetry_d · w(n_d)` and is flagged
 * `priorMissing:<d>`; at `n = 0` that is 0 — the dimension contributes nothing
 * and cannot decide. Missing data is NEVER normalized into a neutral 0.5.
 */
export function scoreDimension(dimension: TaskDimension, evidence: DimensionEvidence | undefined): DimensionScore {
  const k = DIMENSION_K[dimension];
  const telemetry = evidence?.telemetry;
  const n = telemetry?.n ?? 0;
  const weight = telemetryWeight(n, k);
  const { chosen, reason, excluded } = selectPrior(dimension, evidence?.priors ?? []);

  const score: DimensionScore = {
    dimension,
    k,
    n,
    weight,
    excludedPriors: excluded,
    ...(evidence?.telemetryWithheld ? { telemetryWithheld: evidence.telemetryWithheld } : {}),
    ...(telemetry ? { telemetry: { value: telemetry.value, metric: telemetry.metric, cohort: telemetry.cohort } } : {}),
    ...(chosen
      ? {
          prior: {
            value: chosen.value,
            normalizationVersion: chosen.normalizationVersion,
            source: String(chosen.provenance.source),
            tier: chosen.provenance.tier,
            observedAt: chosen.provenance.observedAt,
            ...(chosen.provenance.benchmark?.release ? { benchmarkRelease: chosen.provenance.benchmark.release } : {}),
            ...(chosen.provenance.benchmark?.publishedAt ? { benchmarkPublishedAt: chosen.provenance.benchmark.publishedAt } : {}),
            freshness: chosen.freshness,
            ...(chosen.raw ? { raw: chosen.raw } : {}),
            selectedBecause: reason,
          },
        }
      : {}),
  };

  if (chosen && telemetry) {
    score.score = weight * telemetry.value + (1 - weight) * chosen.value;
    return score;
  }
  if (chosen) {
    // n = 0, so w = 0 and the prior carries the dimension alone.
    score.score = chosen.value;
    return score;
  }
  if (telemetry) {
    score.score = weight * telemetry.value;
    score.missing = `priorMissing:${dimension}`;
    if (weight === 0) score.missing = `priorMissing:${dimension} and no telemetry — contributes nothing`;
    return score;
  }
  score.missing = `priorMissing:${dimension} and no telemetry — contributes nothing`;
  return score;
}

// --- selection --------------------------------------------------------------

export interface SelectModelInput {
  classification: TaskClassification;
  candidates: ModelCandidateInput[];
  /** The operator's explicit model intent, already applied as a filter upstream. */
  userOverride?: { selector: string; assistantId?: string };
  activation: ActivationGateResult;
  /** What execution would request WITHOUT K13 — the operator's own selector, if any. */
  requestedModelSelector?: string;
  /**
   * The assistant this same routing decision chose. A model recommendation may
   * only be committed onto the run that will actually happen, so a winner on
   * any other assistant is advisory however good its score.
   */
  chosenAssistantId?: AssistantId;
  /** P1-5: recorded on the recommendation as given; selection never reads it. */
  effortPlan?: EffortPlan;
}

/**
 * Compute a model recommendation. Advisory while `activation.active` is false —
 * the shipped default (§11 of the K13 brief) — and, when every gate passes, the
 * durable commitment the execution request is materialized from. Hard filters
 * have already run; this function never revisits them and cannot make an
 * ineligible candidate eligible.
 */
export function selectModel(input: SelectModelInput): ModelRecommendation {
  const { classification } = input;
  const candidates: CandidateScore[] = input.candidates.map((c) => {
    const eligible = c.filterFailures.length === 0;
    const dimensions = TASK_DIMENSIONS.map((d) => scoreDimension(d, c.evidence[d]));
    let weighted = 0;
    let coverage = 0;
    for (const dimension of dimensions) {
      if (dimension.score === undefined) continue;
      const w = classification.weights[dimension.dimension];
      weighted += w * dimension.score;
      coverage += w;
    }
    return {
      assistantId: c.assistantId,
      selector: c.selector,
      label: `${c.assistantId}/${c.selector}`,
      identity: c.identity,
      eligible,
      filterFailures: c.filterFailures,
      advisories: c.advisories,
      dimensions,
      // Only the dimensions that actually produced a number are averaged. A
      // dimension with no evidence is absent from BOTH sides of the ratio
      // rather than being folded in as a neutral value.
      ...(eligible && coverage > 0 ? { total: weighted / coverage } : {}),
      evidenceCoverage: coverage,
    };
  });

  const scored = candidates
    .filter((c) => c.eligible && c.total !== undefined)
    // Deterministic total order: score desc, then evidence coverage desc, then label.
    .sort((a, b) => b.total! - a.total! || b.evidenceCoverage - a.evidenceCoverage || a.label.localeCompare(b.label));

  const missingEvidence = TASK_DIMENSIONS.filter((d) =>
    candidates.every((c) => c.dimensions.find((x) => x.dimension === d)?.score === undefined),
  ).map((d) => `no usable ${d} evidence for any candidate`);

  const winner = scored[0];
  const runnerUp = scored[1];
  const reason = winner
    ? `highest blended score ${winner.total!.toFixed(3)} over ${winner.dimensions.filter((d) => d.score !== undefined).map((d) => d.dimension).join(", ")}`
    : candidates.some((c) => c.eligible)
      ? "no candidate has any usable evidence — nothing is recommended"
      : "no eligible candidate";

  // The commitment, and the ONLY thing that makes this decision `applied`. An
  // explicit operator model is higher-priority hard intent, so K13 never
  // commits over it; and a winner on an assistant this decision did not choose
  // describes a run that will not happen.
  const applied =
    input.activation.active && winner && !input.userOverride && winner.assistantId === input.chosenAssistantId
      ? { assistantId: winner.assistantId, selector: winner.selector, label: winner.label }
      : undefined;
  const execution = {
    authority: "ExecutionRequest.model" as const,
    ...(applied
      ? { requestedModelSelector: applied.selector }
      : input.requestedModelSelector
        ? { requestedModelSelector: input.requestedModelSelector }
        : {}),
    decidedBy: applied ? ("k13-recommendation" as const) : input.userOverride ? ("operator-override" as const) : ("unchanged" as const),
    detail: applied
      ? `every activation gate passed: this routing decision commits ${applied.label}, and request materialization projects it into ExecutionRequest.model`
      : input.userOverride
        ? "the operator named a model; that intent outranks any recommendation and execution requests it unchanged"
        : input.activation.active
          ? winner
            ? `the winner ${winner.label} is not on the assistant this decision chose${input.chosenAssistantId ? ` (${input.chosenAssistantId})` : ""}, so it stays advisory`
            : "no candidate could be scored, so there is nothing to commit"
          : "activation is off: execution is untouched and ExecutionRequest.model remains whatever the operator asked for",
  };

  return {
    schemaVersion: 2,
    mode: applied ? "applied" : "shadow",
    classification,
    candidates,
    ...(winner ? { recommended: winner.label } : {}),
    reason,
    ...(winner && runnerUp
      ? {
          tieBreaker:
            winner.total! === runnerUp.total!
              ? winner.evidenceCoverage === runnerUp.evidenceCoverage
                ? `tied with ${runnerUp.label} on score and coverage; won on stable label order`
                : `tied with ${runnerUp.label} on score; won on wider evidence coverage`
              : `over ${runnerUp.label} (${runnerUp.total!.toFixed(3)})`,
        }
      : {}),
    missingEvidence,
    ...(input.userOverride
      ? {
          userOverride: {
            selector: input.userOverride.selector,
            ...(input.userOverride.assistantId ? { assistantId: input.userOverride.assistantId } : {}),
            satisfied: candidates.some((c) => c.selector === input.userOverride!.selector && c.eligible),
            detail: candidates.some((c) => c.selector === input.userOverride!.selector && c.eligible)
              ? "the named model passed every hard filter"
              : "the named model is unavailable or incompatible — no substitute is chosen for it",
          },
        }
      : {}),
    activation: input.activation,
    ...(applied ? { applied } : {}),
    execution,
    ...(input.effortPlan ? { effortPlan: input.effortPlan } : {}),
  };
}

/** The smallest blended-score lead a preview treats as a real choice (D2 default, 2026-12-23). */
export const CLEAR_WINNER_MARGIN = 0.03;

/**
 * Least share of the classification weight the leader's evidence must cover. `total` is a mean over
 * only the dimensions that contributed, so without this a coding part could be "won" on price alone.
 */
export const MIN_RANKED_COVERAGE = 0.5;

export interface WinnerClarity {
  status: "ranked" | "no-clear-winner" | "no-evidence";
  /** `assistantId/selector` of the top compared candidate, when there is one. */
  winner?: string;
  /** The rival that comes closest to the winner. */
  runnerUp?: string;
  /** The winner's worst-case lead over `runnerUp`; absent with fewer than two compared candidates. */
  margin?: number;
  /** Dimensions that at least one eligible candidate has no evidence for, compared or not. The operator preview does not show it. */
  omitted?: TaskDimension[];
}

export interface WinnerClarityOptions {
  /** Dimensions a candidate must have evidence for to be compared at all. */
  requires?: readonly TaskDimension[];
  margin?: number;
}

/**
 * Advisory reading of a recommendation for a preview. It never presents a near tie, or a gap in the
 * evidence, as a choice:
 *
 * - A candidate with no evidence, or without a `requires` dimension, is not compared. When that leaves
 *   one of several eligible candidates, it won by default and not on evidence: `no-clear-winner`.
 * - A model cannot become the winner by losing its own evidence. `total` averages only what is known,
 *   so losing a bad price can raise it. Here a missing score counts as 0 for the leader and as 1 for a
 *   rival, so with full evidence this is the plain score difference.
 * - A dimension that neither of the two has is left out. That can still turn a leader's near tie into
 *   a win, when both have now lost the dimension that kept them close.
 * - A lead under `margin` is `no-clear-winner`. A leader whose evidence covers less than
 *   `MIN_RANKED_COVERAGE` of the weight is `no-evidence`.
 *
 * Reads only the recommendation; `selectModel`, its `recommended` and its activation are unchanged.
 */
export function winnerClarity(
  rec: Pick<ModelRecommendation, "candidates" | "classification">,
  { requires = [], margin = CLEAR_WINNER_MARGIN }: WinnerClarityOptions = {},
): WinnerClarity {
  const { weights } = rec.classification;
  const eligible = rec.candidates
    .filter((c) => c.eligible)
    .map((c) => {
      const scores = new Map(c.dimensions.flatMap((d) => (d.score === undefined ? [] : [[d.dimension, d.score] as const])));
      const floor = TASK_DIMENSIONS.reduce((sum, d) => sum + weights[d] * (scores.get(d) ?? 0), 0);
      return { label: c.label, coverage: c.evidenceCoverage, scores, floor };
    });
  const compared = eligible
    .filter((c) => c.scores.size > 0 && requires.every((d) => c.scores.has(d)))
    .sort((a, b) => b.floor - a.floor || b.coverage - a.coverage || a.label.localeCompare(b.label));
  const [first, ...rivals] = compared;
  if (!first || first.coverage < MIN_RANKED_COVERAGE - 1e-9) return { status: "no-evidence" };

  const omitted = TASK_DIMENSIONS.filter((d) => eligible.some((c) => !c.scores.has(d)));
  const gaps = omitted.length ? { omitted } : {};
  let closest: { label: string; lead: number } | undefined;
  for (const rival of rivals) {
    const known = TASK_DIMENSIONS.filter((d) => first.scores.has(d) || rival.scores.has(d));
    const weight = known.reduce((sum, d) => sum + weights[d], 0);
    const lead = known.reduce((sum, d) => sum + weights[d] * ((first.scores.get(d) ?? 0) - (rival.scores.get(d) ?? 1)), 0) / weight;
    if (!closest || lead < closest.lead) closest = { label: rival.label, lead };
  }
  if (!closest) return { status: eligible.length === 1 ? "ranked" : "no-clear-winner", winner: first.label, ...gaps };
  return { status: closest.lead >= margin ? "ranked" : "no-clear-winner", winner: first.label, runnerUp: closest.label, margin: closest.lead, ...gaps };
}

// --- activation gate --------------------------------------------------------

export interface ActivationGate {
  name: string;
  passed: boolean;
  detail: string;
}

export interface ActivationGateResult {
  /** TRUE only when EVERY gate passed. Fail-closed by construction. */
  active: boolean;
  gates: ActivationGate[];
}

export interface ActivationGateInput {
  /** `models.selection.enabled`. Default false; nothing else can imply it. */
  configEnabled: boolean;
  /** Candidates whose resolved per-model cohort reached `k` on some dimension. */
  candidatesAtOrAboveK: number;
  /** Earliest persisted shadow recommendation, ISO. Absent = no shadow log yet. */
  shadowLogSince?: string;
  /** Operator attestation that the shadow log was reviewed, ISO. */
  shadowReviewedAt?: string;
  /** Operator/CI attestation that the K8 egress + security test was green, ISO. */
  egressVerifiedAt?: string;
  /** Recommendations that named a candidate which had failed a hard filter. */
  hardFilterViolations: number;
  now: Date;
}

export const SHADOW_REVIEW_WINDOW_MS = 7 * 24 * 3600_000;
/** An attestation older than this is not evidence about today's build. */
export const ATTESTATION_TTL_MS = 30 * 24 * 3600_000;

/**
 * The §4.4.3 activation gate, fail-closed: every gate must pass, and an
 * unknown, unparseable or absent input is a failure, never a pass. The result
 * is persisted inside every shadow recommendation so "why is this still
 * shadow?" is answered by the record itself.
 */
export function evaluateActivationGate(input: ActivationGateInput): ActivationGateResult {
  const nowMs = input.now.getTime();
  const age = (iso: string | undefined): number | undefined => {
    if (!iso) return undefined;
    const parsed = Date.parse(iso);
    return Number.isFinite(parsed) ? nowMs - parsed : undefined;
  };

  const shadowAge = age(input.shadowLogSince);
  const reviewAge = age(input.shadowReviewedAt);
  const egressAge = age(input.egressVerifiedAt);

  const gates: ActivationGate[] = [
    {
      name: "config",
      passed: input.configEnabled === true,
      detail: input.configEnabled
        ? "models.selection.enabled is explicitly true"
        : "models.selection.enabled is false (the shipped default)",
    },
    {
      name: "telemetry",
      passed: input.candidatesAtOrAboveK >= 2,
      detail: `${input.candidatesAtOrAboveK} candidate(s) have resolved per-model telemetry at or above k; a pair (2) is required`,
    },
    {
      name: "shadow-week",
      passed: shadowAge !== undefined && shadowAge >= SHADOW_REVIEW_WINDOW_MS,
      detail:
        shadowAge === undefined
          ? "no shadow recommendation has been recorded yet"
          : `the shadow log spans ${Math.floor(shadowAge / 86_400_000)} day(s); 7 are required`,
    },
    {
      name: "shadow-reviewed",
      passed:
        reviewAge !== undefined &&
        reviewAge >= 0 &&
        reviewAge <= ATTESTATION_TTL_MS &&
        shadowAge !== undefined &&
        // The review must have looked at a full week of log, not at a log that
        // only reached a week AFTER someone signed it off.
        shadowAge - reviewAge >= SHADOW_REVIEW_WINDOW_MS,
      detail:
        reviewAge === undefined
          ? "models.selection.shadowReviewedAt is not set — no operator has attested to reviewing the shadow log"
          : reviewAge < 0
            ? "models.selection.shadowReviewedAt is in the future"
            : reviewAge > ATTESTATION_TTL_MS
              ? "the shadow-log review attestation is older than 30 days"
              : shadowAge === undefined || shadowAge - reviewAge < SHADOW_REVIEW_WINDOW_MS
                ? "the attested review predates a full week of shadow log"
                : "an operator attested to reviewing at least one week of shadow log",
    },
    {
      name: "no-filter-violations",
      passed: input.hardFilterViolations === 0,
      detail:
        input.hardFilterViolations === 0
          ? "no recorded shadow recommendation named a hard-filtered candidate"
          : `${input.hardFilterViolations} recorded recommendation(s) named a hard-filtered candidate`,
    },
    {
      name: "egress-verified",
      passed: egressAge !== undefined && egressAge >= 0 && egressAge <= ATTESTATION_TTL_MS,
      detail:
        egressAge === undefined
          ? "models.selection.egressVerifiedAt is not set — the K8 egress/security test is not attested"
          : egressAge < 0
            ? "models.selection.egressVerifiedAt is in the future"
            : egressAge > ATTESTATION_TTL_MS
              ? "the egress/security attestation is older than 30 days"
              : "the K8 egress/security test is attested green",
    },
  ];

  return { active: gates.every((g) => g.passed), gates };
}
