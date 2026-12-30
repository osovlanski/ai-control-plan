import {
  DIMENSION_K,
  EFFORT_CHOICE_VERSION,
  EFFORT_UNKNOWN,
  HARNESS_MAJOR,
  OBSERVED_EFFORT_RULE,
  OBSERVED_RESOLUTION_FRESHNESS_DAYS,
  OBSERVED_RESOLUTION_RULE,
  OBSERVED_RESOLUTION_RUNS,
  TASK_DIMENSIONS,
  chooseEffort,
  classifyTask,
  effortLevelFor,
  sizeOf,
  plannedClaudeEffort,
  qualityBenchmark,
  evaluateActivationGate,
  modelKey,
  normalizeBenchmark,
  runtimeKindFor,
  selectModel,
} from '@agent-plane/core';
import type {
  RoutingProfile,
  SizedTask,
  TaskEffortLevel,
  TaskHistory,
  AssistantId,
  BenchmarkPrior,
  CandidateEffort,
  CandidateIdentity,
  DimensionEvidence,
  DimensionPrior,
  DimensionTelemetry,
  EffortLadderId,
  EffortPlan,
  ExecutionRequest,
  IdentityObservation,
  ModelCandidateInput,
  ModelCatalogEntry,
  ModelRecommendation,
  ModelPrice,
  ModelPriceView,
  Provenance,
  RoutingExplanation,
  SelectionEvidenceSource,
  TaskDimension,
  TaskIntent,
  TaskClearShadow,
  TaskSizeDecision,
} from '@agent-plane/core';
import type { ResolvedConfig } from '../config.js';
import type { Db } from '../db/index.js';
import { AA_SPEED_SCALE_MAX } from './artificial-analysis.js';
import type { ModelCatalogService } from './model-catalog.js';
import type { Registry } from './registry.js';
import { cohortId, modelCohorts, type ModelCohort } from './telemetry.js';

/**
 * K13 assembly — the impure half of model selection (§4.4.3).
 *
 * It gathers what already exists on this machine (provider discovery manifests,
 * the K7 catalog with its K8 priors, this workspace's own runs) and hands a
 * fully sourced picture to the pure kernel in `@agent-plane/core`. It decides
 * nothing itself.
 *
 * SHADOW. Nothing here writes `ExecutionRequest.model`, `RunSpec.model`, the
 * chosen assistant, or anything the provider call reads. The recommendation is
 * persisted inside `routing_decisions.explanation.modelRecommendation` and is
 * read by the UI and by this module's own activation audit — nowhere else.
 */

/**
 * Cost normalization, `price-normalization-v2`. A fixed ABSOLUTE rescale, like
 * K8's benchmark normalization: no cross-model dataset is needed, so ties and
 * outliers have no degenerate case and an out-of-range price simply clamps.
 * Bump the version on ANY change to the mix or the scale.
 *
 * v1 was linear from $0 to $50/Mtok, a scale set when the dearest model cost
 * $15/$75. At 2026-12 list prices it put every Claude model between 0.89 and
 * 1.0, so a model at a quarter of another's price scored only ~0.04 higher and
 * cost could not separate them. v2 is logarithmic between COST_FLOOR and
 * COST_SCALE: each halving of price adds the same score, which is how price
 * ratios between model tiers actually differ.
 */
export const PRICE_NORMALIZATION_VERSION = 'price-normalization-v2';
/**
 * The reference token mix a cost prior is priced at. Agentic runs are strongly
 * input-heavy (repository context, transcripts, tool output), so a naive
 * input/output average would misrank a model with cheap input and dear output.
 * Fixed and provider-neutral: it is a property of how this plane runs work.
 */
export const COST_REFERENCE_MIX = { input: 0.9, output: 0.1 };
/** USD per Mtok at the reference mix that normalizes to 0.0. Above it clamps. */
export const COST_SCALE_USD_PER_MTOK = 50;
/** USD per Mtok at the reference mix that normalizes to 1.0. Below it clamps. */
export const COST_FLOOR_USD_PER_MTOK = 0.1;

/** `price-normalization-v2`: log-scaled, cheaper is better, clamped to [0, 1]. */
export function normalizePrice(perMtok: number): number | undefined {
  if (!Number.isFinite(perMtok) || perMtok < 0) return undefined;
  if (perMtok <= COST_FLOOR_USD_PER_MTOK) return 1;
  if (perMtok >= COST_SCALE_USD_PER_MTOK) return 0;
  return Math.log(COST_SCALE_USD_PER_MTOK / perMtok) / Math.log(COST_SCALE_USD_PER_MTOK / COST_FLOOR_USD_PER_MTOK);
}

/**
 * The size of one reference task, in Mtok. It turns a cost per task into the same $/Mtok scale as the
 * price prior, so own cost telemetry and list price are blended on one curve. Until 2026-12-23 the
 * telemetry was linear to $1 per task, which pulled a model's cost score down as its runs accrued.
 * A round-number assumption, not a measured median: about $0.033 scores 1.0 and $16.50 scores 0.0.
 */
export const REFERENCE_TASK_MTOK = 0.33;
export const TASK_COST_NORMALIZATION_VERSION = 'task-cost-normalization-v2';
/** `task-cost-normalization-v2`: a completed task's cost on the `price-normalization-v2` curve. */
export function normalizeTaskCost(usd: number): number | undefined {
  return normalizePrice(usd / REFERENCE_TASK_MTOK);
}

/** USD per task that normalizes to 0.0 in the offline joint replay (operator-joint-routing.ts) only. */
export const COST_SCALE_USD_PER_TASK = 1;

/** The cost prior's pinned source label — K7 price evidence, never a benchmark's pricing. */
const COST_PRIOR_SOURCE: SelectionEvidenceSource = 'k7:price-evidence';

export interface RecommendModelDeps {
  db: Db;
  config: ResolvedConfig;
  registry: Registry;
  catalog: ModelCatalogService;
  now?: () => Date;
}

/**
 * Build the shadow model recommendation for one routing decision.
 *
 * `assistantFilters` is the router's OWN per-assistant hard-filter verdict,
 * passed in rather than recomputed: auth, capability, workspace policy, quota
 * projection and cooldown are decided once, by `route()`, so model-level
 * filtering can never drift from assistant-level filtering (I-M4's rule applied
 * to filters). This function adds only the filters that are about a MODEL.
 */
export function recommendModel(
  deps: RecommendModelDeps,
  intent: TaskIntent,
  assistantFilters: RoutingExplanation['candidates'],
  /** The assistant this same routing decision chose, if any — see `SelectModelInput`. */
  chosenAssistantId?: AssistantId,
  /** What the task's own work already showed, which moves it up a size. */
  history?: TaskHistory,
): ModelRecommendation {
  const now = deps.now ?? (() => new Date());
  const at = now();
  const classification = classifyTask(intent);
  const effort = effortPlan(deps, intent, classification, history);
  const catalog = deps.catalog.list();
  const cohorts = modelCohorts(deps.db, { taskKind: classification.taskKind, harnessMajor: HARNESS_MAJOR, now });
  const baseConfig = baseConfigAttestation(deps.config.models.selection.baseConfigAttestedAt, at);
  const filtersByAssistant = new Map(assistantFilters.map(c => [String(c.assistantId), c]));

  // A workspace security policy that is about the RUN, not the model, but that
  // excludes every candidate when it bites: a read-only workspace may not
  // dispatch a task that will write to a repository.
  const securityFailure =
    deps.config.policy.approvalMode === 'read-only' && intent.repository
      ? 'security policy: the workspace approval mode is read-only and this task writes to a repository'
      : undefined;

  const candidates: ModelCandidateInput[] = [];
  const measured = new Map<ModelCandidateInput, BenchmarkPrior[]>();
  for (const assistant of deps.registry.list()) {
    const manifest = assistant.manifestParsed;
    const assistantFilter = filtersByAssistant.get(assistant.id);
    const assistantFailures = assistantFilter?.filterFailures ?? ['assistant was not evaluated by the router'];
    // No manifest = no advertised selector = no candidate to reason about. The
    // assistant's own failure is already recorded in the routing explanation.
    for (const model of manifest?.core.models ?? []) {
      const identity: CandidateIdentity = {
        ...resolveCandidateIdentity(deps.db, {
          assistantId: assistant.id,
          provider: assistant.provider,
          selector: model.id,
          catalog,
          now,
        }),
        effort: plannedCandidateEffort(deps.config, effort, assistant.id) ?? resolveCandidateEffort(deps.db, { assistantId: assistant.id, selector: model.id, now }),
      };
      const entry = identity.resolvedModelKey
        ? catalog.find((e) => e.modelKey === identity.resolvedModelKey)
        : undefined;

      const filterFailures = [...assistantFailures];
      const accountFailure = assistantFilter?.excludedModels?.[model.id];
      if (typeof accountFailure === "string") filterFailures.push(accountFailure);
      if (securityFailure) filterFailures.push(securityFailure);
      // Model compatibility: the selector must be one this assistant advertises.
      // (It is, by construction of this loop — the inverse case is the override
      // below, which names a selector nobody advertises.)
      if (intent.overrides?.assistantId && intent.overrides.assistantId !== assistant.id) {
        filterFailures.push(`excluded by the operator's explicit assistant override (${intent.overrides.assistantId})`);
      }
      if (intent.overrides?.model && intent.overrides.model !== model.id) {
        filterFailures.push(`excluded by the operator's explicit model override (${intent.overrides.model})`);
      }

      // Declared minimum context window. Unknown capacity is ADVISORY until the
      // task declares a minimum — then "we do not know" is not "big enough".
      const advisories: string[] = [];
      const capacity = entry?.contextWindowTokens?.value;
      const minContext = intent.requirements?.minContextTokens;
      if (minContext !== undefined) {
        if (capacity === undefined) {
          filterFailures.push(
            `context window unknown and the task declares a minimum of ${minContext} tokens`,
          );
        } else if (capacity < minContext) {
          filterFailures.push(
            `context window ${capacity} is below the task's declared minimum of ${minContext} tokens`,
          );
        }
      } else if (capacity === undefined) {
        advisories.push('context window unknown (advisory: the task declares no minimum)');
      }
      // Not an exclusion: a withheld prior only changes what evidence is offered.
      const effortTagged = (entry?.benchmarkPriors ?? []).filter(isEffortTagged);
      const effortMismatched = effortTagged.filter((p) => !effortMatches(p, identity.effort)).length;
      if (identity.resolvedModelKey && effortMismatched > 0) {
        advisories.push(
          identity.effort && identity.effort.basis !== 'unknown'
            ? `${effortMismatched} benchmark prior(s) withheld: each scores a reasoning effort other than the ${identity.effort.value} this candidate${identity.effort.basis === 'planned-effort' ? ' would run at' : "'s runs report"}`
            : `${effortMismatched} benchmark prior(s) withheld: each scores one reasoning effort and this candidate's runs bind no effort`,
        );
      }
      if (!baseConfig.fresh && identity.resolvedModelKey && (entry?.benchmarkPriors?.length ?? 0) > 0) {
        advisories.push(`benchmark prior withheld: ${baseConfig.reason}`);
      }

      const priors = attachablePriors(entry, identity, baseConfig);
      const candidate: ModelCandidateInput = {
        assistantId: assistant.id as AssistantId,
        provider: assistant.provider,
        selector: model.id,
        identity,
        filterFailures,
        advisories,
        evidence: gatherEvidence(entry, assistant.id, identity, cohorts, priors, {
          servingProvider: assistant.provider,
          ...(deps.config.assistants[assistant.id]?.accountKind
            ? { accountKind: deps.config.assistants[assistant.id]!.accountKind! }
            : {}),
        }),
      };
      candidates.push(candidate);
      measured.set(candidate, priors);
    }
  }

  // The quality prior comes from one benchmark for every candidate, so it is picked once all of them are known.
  const eligible = candidates.filter((c) => c.filterFailures.length === 0);
  const quality = qualityBenchmark(classification.taskKind, eligible.map((c) => measured.get(c) ?? []));
  for (const [candidate, priors] of measured) {
    candidate.evidence.coding!.priors.push(...priors.filter((p) => p.dimension !== 'speed' && p.raw.metric === quality).map(asDimensionPrior));
  }

  // An override that names a selector no assistant advertises must fail
  // truthfully rather than silently landing on something else, so it appears as
  // its own unavailable candidate.
  const override = intent.overrides?.model;
  if (override && !candidates.some((c) => c.selector === override)) {
    candidates.push({
      assistantId: (intent.overrides?.assistantId ?? 'unknown') as AssistantId,
      provider: 'unknown',
      selector: override,
      identity: { basis: 'unresolved', evidence: 'no configured assistant advertises this selector' },
      filterFailures: ['the operator named a model no configured assistant advertises'],
      advisories: [],
      evidence: {},
    });
  }

  return selectModel({
    classification,
    candidates,
    ...(override ? { userOverride: { selector: override, ...(intent.overrides?.assistantId ? { assistantId: intent.overrides.assistantId } : {}) } } : {}),
    activation: activationGate(deps, candidates, cohorts, at),
    ...(intent.overrides?.model ? { requestedModelSelector: intent.overrides.model } : {}),
    ...(chosenAssistantId ? { chosenAssistantId } : {}),
    effortPlan: effort,
  });
}

// --- effort -----------------------------------------------------------------

/** The effort ladder an assistant's harness uses, if the plane knows one. */
function effortLadderOf(provider: string, manifest: { providerDetail?: Record<string, unknown> } | undefined): EffortLadderId | undefined {
  // A fake stands in for a harness per instance (`providerDetail.harness`); every
  // real provider's harness is fixed by the runtime catalogue.
  const harness = runtimeKindFor(provider)?.harness ?? (provider === 'fake' ? manifest?.providerDetail?.harness : undefined);
  return harness === 'claude-code' || harness === 'codex' ? harness : undefined;
}

/**
 * The level the operator gave this size on this assistant (`models.taskSizes`), or `level`. Only the `auto`
 * profile asks the table: any other one, and a request that asks for speed or low cost, says it directly.
 */
export function ownEffort(config: Pick<ResolvedConfig, 'models'>, assistantId: string, profile: RoutingProfile, task: SizedTask, level: TaskEffortLevel): TaskEffortLevel {
  return profile === 'auto' && level !== 'low' ? config.models?.taskSizes?.[assistantId]?.[task.size]?.effort ?? level : level;
}

/**
 * P1-5: the effort the task's routing profile would choose on each assistant
 * (`effort-choice-v2`). SHADOW: recorded on the recommendation, handed to no
 * adapter. OpenRouter is reported as pinned, because its adapter already passes
 * the workspace's `reasoningEffort` (default `high`) on every run.
 */
export function effortPlan(
  deps: Pick<RecommendModelDeps, 'config' | 'registry'>,
  intent: Pick<TaskIntent, 'profile' | 'goal' | 'constraints' | 'planPart'>,
  classification: Parameters<typeof effortLevelFor>[1],
  history?: TaskHistory,
): EffortPlan {
  const task = sizeOf(intent, history);
  const { level, rule } = effortLevelFor(intent.profile, classification, task);
  const choices = deps.registry.list().map((assistant) => {
    const ladder = effortLadderOf(assistant.provider, assistant.manifestParsed ?? undefined);
    const configured = deps.config.assistants[assistant.id]?.options?.reasoningEffort;
    const pinned =
      assistant.provider === 'openrouter' ? (typeof configured === 'string' ? configured : 'high') : undefined;
    return chooseEffort({ assistantId: assistant.id, ...(ladder ? { ladder } : {}), level: ownEffort(deps.config, assistant.id, intent.profile, task, level), ...(pinned ? { pinned } : {}) });
  });
  return { version: EFFORT_CHOICE_VERSION, mode: 'shadow', profile: intent.profile, level, rule, choices };
}

/**
 * P1-5 follow-up (`models.selection.applyEffort`): the effort the request's own routing decision
 * planned for the assistant it runs on, when that assistant's harness is Claude Code. Read from
 * the durable decision (`modelRecommendation.effortPlan`), never recomputed at launch, so a run
 * applies exactly what the audit shows was planned. Undefined for any other harness, a decision
 * with no plan, or a value off the Claude ladder. One exception: a decision by task size may carry the
 * level that belongs to the model it chose, and that level goes only with that model. The clear rule does the same.
 */
export function plannedEffortForRequest(db: Db, request: Pick<ExecutionRequest, 'assistantId' | 'routingDecisionRef' | 'model'>): string | undefined {
  const id = Number(request.routingDecisionRef);
  if (!Number.isInteger(id)) return undefined;
  const row = db.prepare('SELECT explanation FROM routing_decisions WHERE id = ?').get(id) as { explanation: string } | undefined;
  if (!row) return undefined;
  let explained: { chosen?: string; taskClear?: TaskClearShadow; taskSize?: TaskSizeDecision; modelSelection?: { source?: string }; modelRecommendation?: { effortPlan?: EffortPlan } };
  try {
    explained = JSON.parse(row.explanation) as typeof explained;
  } catch {
    return undefined;
  }
  const { chosen, taskClear, taskSize, modelRecommendation } = explained;
  // Only when the clear rule's model is the one that runs: a pinned or a K13 model keeps the planned level.
  if (taskClear?.choice && chosen === request.assistantId && taskClear.choice.selector === request.model?.id && explained.modelSelection?.source === "task-clear") return taskClear.choice.effort;
  if (taskSize?.effort) return chosen === request.assistantId && taskSize.selector === request.model?.id ? taskSize.effort : undefined;
  return plannedClaudeEffort(modelRecommendation?.effortPlan, request.assistantId);
}

/**
 * The effort this very task would run at, when the plane itself sets it (`models.selection.applyEffort`
 * with the Harness on). Then the level is a fact about the coming run, not something past runs have to
 * agree on, so ordinary work at another level does not clear a model's evidence. Undefined when no
 * planned level reaches the assistant: its own runs decide, as before.
 */
export function plannedCandidateEffort(
  config: Pick<ResolvedConfig, 'models' | 'execution'>,
  plan: EffortPlan,
  assistantId: string,
): CandidateEffort | undefined {
  if (config.models.selection.applyEffort !== true || !config.execution.harnessModes.single) return undefined;
  const value = plannedClaudeEffort(plan, assistantId);
  return value === undefined ? undefined : {
    basis: 'planned-effort',
    value,
    evidence: `the plane starts ${assistantId} at effort ${value} (${plan.rule}; models.selection.applyEffort)`,
  };
}

/**
 * Bind a candidate's effort from its own runs, by the same last-N rule as
 * observed model resolution (`last-n-effort-agreement-v1`): the newest N runs on
 * this assistant that requested this selector must all report one effort, the
 * newest within F days. A run that reported no effort counts as `unknown`, so a
 * mix of reported and unreported runs binds nothing. Unbound is `unknown`: the
 * candidate then reads only the `unknown`-effort cohort.
 */
export function resolveCandidateEffort(
  db: Db,
  input: { assistantId: string; selector: string; now?: () => Date; requiredRuns?: number; freshnessDays?: number },
): CandidateEffort {
  const requiredRuns = input.requiredRuns ?? OBSERVED_RESOLUTION_RUNS;
  const freshnessDays = input.freshnessDays ?? OBSERVED_RESOLUTION_FRESHNESS_DAYS;
  const nowMs = (input.now?.() ?? new Date()).getTime();
  const rows = db
    .prepare(
      `SELECT effort_reported, started_at FROM runs
        WHERE assistant_id = ? AND model_requested = ?
        ORDER BY started_at DESC, rowid DESC
        LIMIT ?`,
    )
    .all(input.assistantId, input.selector, requiredRuns) as Array<{ effort_reported: string | null; started_at: string }>;
  const unknown = (evidence: string, observation?: CandidateEffort['observation']): CandidateEffort => ({
    basis: 'unknown',
    value: EFFORT_UNKNOWN,
    evidence,
    ...(observation ? { observation } : {}),
  });
  if (rows.length === 0) {
    return unknown(`no run on ${input.assistantId} has requested "${input.selector}", so no effort is observed`);
  }
  const reportedEfforts = [...new Set(rows.map((r) => r.effort_reported ?? EFFORT_UNKNOWN))].sort();
  const newest = rows[0]!.started_at;
  const ageDays = (nowMs - Date.parse(newest)) / 86_400_000;
  const observation: NonNullable<CandidateEffort['observation']> = {
    rule: OBSERVED_EFFORT_RULE,
    requiredRuns,
    freshnessDays,
    runsExamined: rows.length,
    reportedEfforts,
    newestObservedAt: newest,
  };
  const refusals: string[] = [];
  if (reportedEfforts.length > 1) refusals.push(`its last ${rows.length} run(s) disagree (${reportedEfforts.join(', ')})`);
  else if (reportedEfforts[0] === EFFORT_UNKNOWN) refusals.push(`none of its last ${rows.length} run(s) reported an effort`);
  if (rows.length < requiredRuns) refusals.push(`only ${rows.length} of the ${requiredRuns} runs required`);
  if (!(ageDays <= freshnessDays)) {
    refusals.push(`the newest run started ${ageDays.toFixed(1)} days ago, older than ${freshnessDays} days`);
  }
  if (refusals.length > 0) {
    return unknown(
      `effort of "${input.selector}" on ${input.assistantId} is unknown: ${refusals.join('; ')} (last-${requiredRuns} rule, newest ${newest})`,
      observation,
    );
  }
  return {
    basis: 'observed-effort',
    value: reportedEfforts[0]!,
    evidence:
      `the last ${requiredRuns} runs on ${input.assistantId} requesting "${input.selector}" all reported effort ` +
      `${reportedEfforts[0]} (provider-reported on run.started; newest ${newest}; freshness ${freshnessDays} days)`,
    observation,
  };
}

/** The effort an effort-tagged AA prior scored (`configuration` carries `effort=<x>`), if any. */
export function priorEffort(prior: { provenance: { benchmark?: { configuration?: string } } }): string | undefined {
  return /(?:^|; )effort=([^;]+)/.exec(prior.provenance.benchmark?.configuration ?? '')?.[1]?.trim().toLowerCase();
}

/**
 * Whether an effort-tagged prior describes this candidate: only when its effort
 * is bound (by the plan or by its own runs) and it is the same level by name. The
 * prior already sits on a provider-scoped catalog entry, so the comparison is
 * always within one vendor's ladder.
 */
function effortMatches(
  prior: { provenance: { benchmark?: { configuration?: string } } },
  effort: CandidateEffort | undefined,
): boolean {
  return effort !== undefined && effort.basis !== 'unknown' && priorEffort(prior) === effort.value;
}

// --- candidate identity -----------------------------------------------------

/**
 * Bind `assistant + runtime selector` to a catalog model identity, or refuse to.
 *
 * Two proofs are accepted, in order:
 *
 *  1. `catalog-exact` — the selector IS a model id the provider's own evidence
 *     established. Nothing to resolve. A selector that some catalog entry of the
 *     same provider lists as an ALIAS is not an id, even when capability
 *     discovery advertised it (Claude's manifest names `opus` / `sonnet`, so the
 *     catalog holds an `anthropic:opus` row with no model behind it). The alias
 *     list is used only to WITHHOLD exactness, never to bind.
 *  2. `observed-resolution` — last-N agreement (K13 A1): take this assistant's
 *     newest runs that requested THIS selector and had the provider report what
 *     it served, up to N. Bind only when there are exactly N, they all report
 *     the same id, and the newest started within F days. Runs older than the
 *     last N never block, so an alias that moved rebinds after N new runs. That
 *     is a measurement, not an inference.
 *
 * An alias table is explicitly NOT a proof. `opus` is a moving CLI alias whose
 * meaning changes under us; binding it to today's catalog row is precisely the
 * historical-alias resolution I-M5 forbids, and it is how an AA reasoning-effort
 * or point-release score would end up attributed to a model it never described.
 * Unbound is a valid outcome: it yields `priorMissing`, never a guess.
 */
export function resolveCandidateIdentity(
  db: Db,
  input: {
    assistantId: string;
    provider: string;
    selector: string;
    catalog: ModelCatalogEntry[];
    now?: () => Date;
    /** N. Default {@link OBSERVED_RESOLUTION_RUNS}. */
    requiredRuns?: number;
    /** F. Default {@link OBSERVED_RESOLUTION_FRESHNESS_DAYS}. */
    freshnessDays?: number;
  },
): CandidateIdentity {
  const key = modelKey(input.provider, input.selector);
  const aliasOf = input.catalog
    .filter((e) => e.provider === input.provider && e.modelKey !== key && e.aliases.some((a) => a.value === input.selector))
    .map((e) => e.modelKey)
    .sort();
  const exact = input.catalog.find(
    // A benchmark-only entry (a new release) is not proof: it needs provider
    // or own evidence to count as `catalog-exact`.
    (e) => e.modelKey === key && e.provenance.tier !== 'external-benchmark',
  );
  if (exact && aliasOf.length === 0) {
    return {
      basis: 'catalog-exact',
      resolvedModelKey: key,
      evidence: `the selector is a catalog model id for ${input.provider}, established by ${exact.provenance.source}`,
    };
  }
  const aliasNote = aliasOf.length
    ? ` ("${input.selector}" is listed as an alias of ${aliasOf.join(', ')}; an alias is a lookup convenience, never a binding)`
    : '';

  const requiredRuns = input.requiredRuns ?? OBSERVED_RESOLUTION_RUNS;
  const freshnessDays = input.freshnessDays ?? OBSERVED_RESOLUTION_FRESHNESS_DAYS;
  const nowMs = (input.now?.() ?? new Date()).getTime();
  // Newest first. The CLI version is `runs.harness_cli_version` (migration 041,
  // written once from `run.started`). Rows from before 041 have it NULL, so only
  // then fall back to the run's own `run.started` payload.
  const history = db
    .prepare(
      `SELECT r.model_resolved AS model_resolved, r.started_at AS started_at,
              COALESCE(r.harness_cli_version,
                (SELECT json_extract(e.payload, '$.version') FROM events e
                  WHERE e.run_id = r.id AND e.type = 'run.started' ORDER BY e.seq LIMIT 1)) AS cli_version
         FROM runs r
        WHERE r.assistant_id = ? AND r.model_requested = ?
          AND r.model_resolved IS NOT NULL
        ORDER BY r.started_at DESC, r.rowid DESC
        LIMIT 200`,
    )
    .all(input.assistantId, input.selector) as Array<{
      model_resolved: string;
      started_at: string;
      cli_version: string | number | null;
    }>;
  // v2: the CLI build decides what an alias means. When the last N disagree,
  // compare only runs of the newest run's build, so two lanes on two builds are
  // not a disagreement. A build bump that serves the same model changes nothing.
  const lastN = history.slice(0, requiredRuns);
  const rows = new Set(lastN.map((r) => r.model_resolved)).size > 1
    ? history.filter((r) => String(r.cli_version) === String(history[0]!.cli_version)).slice(0, requiredRuns)
    : lastN;

  if (rows.length === 0) {
    return {
      basis: 'unresolved',
      evidence:
        `"${input.selector}" is not a catalog model id for ${input.provider} and no run on ${input.assistantId} has ` +
        `reported what it resolves to; an alias is never resolved against today's catalog (I-M5)${aliasNote}`,
    };
  }

  const resolvedIds = [...new Set(rows.map((r) => r.model_resolved))].sort();
  const cliVersions = [...new Set(rows.flatMap((r) => (r.cli_version == null ? [] : [String(r.cli_version)])))].sort();
  const newest = rows[0]!.started_at;
  const ageDays = (nowMs - Date.parse(newest)) / 86_400_000;
  const observation: IdentityObservation = {
    rule: OBSERVED_RESOLUTION_RULE,
    requiredRuns,
    freshnessDays,
    runsExamined: rows.length,
    resolvedIds,
    newestObservedAt: newest,
    cliVersions,
  };
  const seen =
    `newest ${newest}, CLI ${cliVersions.length ? cliVersions.join(', ') : 'version not reported'}`;

  const refusals: string[] = [];
  if (resolvedIds.length > 1) {
    refusals.push(
      `its last ${rows.length} resolved run(s) disagree (${resolvedIds.join(', ')}) — an ambiguous selector carries no prior`,
    );
  }
  if (rows.length < requiredRuns) {
    refusals.push(`only ${rows.length} of the ${requiredRuns} agreeing runs required have reported a resolution`);
  }
  if (!(ageDays <= freshnessDays)) {
    refusals.push(`the newest resolved run started ${ageDays.toFixed(1)} days ago, older than ${freshnessDays} days`);
  }

  if (refusals.length > 0) {
    return {
      basis: 'unresolved',
      evidence:
        `"${input.selector}" on ${input.assistantId} is not bound by observed resolution: ${refusals.join('; ')} ` +
        `(last-${requiredRuns} rule, ${seen})${aliasNote}`,
      observation,
    };
  }
  return {
    basis: 'observed-resolution',
    resolvedModelKey: modelKey(input.provider, resolvedIds[0]!),
    evidence:
      `the last ${requiredRuns} runs on ${input.assistantId} requesting "${input.selector}" were all served as ` +
      `"${resolvedIds[0]}" (provider-reported; ${seen}; freshness ${freshnessDays} days)`,
    observation,
  };
}

// --- evidence gathering -----------------------------------------------------

export const BASE_CONFIG_ATTESTATION_DAYS = 30;

export interface BaseConfigAttestation {
  fresh: boolean;
  /** Why the attestation does or does not count; persisted when it withholds a prior. */
  reason: string;
}

/** An AA prior scored at one named reasoning effort (`configuration` carries `effort=<x>`). */
export function isEffortTagged(prior: { provenance: { benchmark?: { configuration?: string } } }): boolean {
  return /(^|; )effort=/.test(prior.provenance.benchmark?.configuration ?? '');
}

/**
 * Whether the operator's `models.selection.baseConfigAttestedAt` currently
 * vouches that their own Claude configuration sets no effort or thinking
 * override. Unset, unparseable, in the future, or older than 30 days all count
 * as no attestation. Pure: the clock is the caller's.
 */
export function baseConfigAttestation(attestedAt: string | undefined, at: Date): BaseConfigAttestation {
  const key = 'models.selection.baseConfigAttestedAt';
  if (attestedAt === undefined) {
    return {
      fresh: false,
      reason: `${key} is not set, so the operator has not attested that their own Claude settings set no effort or thinking override`,
    };
  }
  const attestedMs = Date.parse(attestedAt);
  if (!Number.isFinite(attestedMs)) {
    return { fresh: false, reason: `${key} (${attestedAt}) is not a valid timestamp` };
  }
  const ageDays = (at.getTime() - attestedMs) / 86_400_000;
  if (ageDays < 0) {
    return { fresh: false, reason: `${key} (${attestedAt}) is in the future` };
  }
  if (ageDays > BASE_CONFIG_ATTESTATION_DAYS) {
    return {
      fresh: false,
      reason: `${key} (${attestedAt}) is ${ageDays.toFixed(1)} days old, older than ${BASE_CONFIG_ATTESTATION_DAYS} days`,
    };
  }
  return { fresh: true, reason: `${key} (${attestedAt}) is ${ageDays.toFixed(1)} days old, within ${BASE_CONFIG_ATTESTATION_DAYS} days` };
}

const asDimensionPrior = (p: BenchmarkPrior): DimensionPrior => ({
  value: p.normalized,
  normalizationVersion: p.normalizationVersion,
  provenance: p.provenance,
  freshness: p.freshness,
  raw: p.raw,
});

// A candidate running under a non-default execution configuration is not the
// thing the benchmark measured. K8 maps only base configurations, so any
// declared execution setting withholds the prior rather than misattributing it.
const configuredDifferently = (identity: CandidateIdentity) => Object.keys(identity.executionSettings ?? {}).length > 0;

/** The benchmark priors a bound candidate is entitled to, for every dimension. */
function attachablePriors(entry: ModelCatalogEntry | undefined, identity: CandidateIdentity, baseConfig: BaseConfigAttestation): BenchmarkPrior[] {
  // The plane sets no effort, but it cannot see the operator's own Claude
  // settings. Benchmark priors attach only under a fresh attestation that they
  // set none; the price prior is a tariff, not a measurement at a configuration.
  if (!identity.resolvedModelKey || configuredDifferently(identity) || !baseConfig.fresh) return [];
  // An effort-tagged AA row (K8 doc §17a) describes one reasoning effort. It
  // attaches only when this candidate's own runs report that same effort
  // (P1-5); otherwise it cannot be shown to match: withhold, never blend.
  return (entry?.benchmarkPriors ?? []).filter((p) => !isEffortTagged(p) || effortMatches(p, identity.effort));
}

/**
 * Attach the priors and own telemetry a bound candidate is entitled to. An
 * unbound candidate gets neither: external evidence about some other model is
 * not evidence about this one. The quality prior is added by the caller
 * (`qualityBenchmark`), because it depends on the other candidates.
 */
function gatherEvidence(
  entry: ModelCatalogEntry | undefined,
  assistantId: string,
  identity: CandidateIdentity,
  cohorts: Map<string, ModelCohort>,
  priors: BenchmarkPrior[],
  account: AccountIdentity,
): Partial<Record<TaskDimension, DimensionEvidence>> {
  const evidence: Partial<Record<TaskDimension, DimensionEvidence>> = {};
  for (const dimension of TASK_DIMENSIONS) evidence[dimension] = { priors: [] };
  if (!identity.resolvedModelKey) return evidence;

  evidence.speed!.priors.push(...priors.filter((p) => p.dimension === 'speed').map(asDimensionPrior));
  if (entry && !configuredDifferently(identity)) {
    const costPrior = priceEvidencePrior(entry, account);
    if (costPrior) evidence.cost!.priors.push(costPrior);
  }

  // P1-5: the cohort of THIS assistant at THIS candidate's effort. An unbound
  // effort reads only the `unknown`-effort cohort.
  const cohort = cohorts.get(cohortId(assistantId, identity.resolvedModelKey, identity.effort?.value ?? EFFORT_UNKNOWN));
  if (cohort) {
    const coding = codingTelemetry(cohort);
    if ('telemetry' in coding) evidence.coding!.telemetry = coding.telemetry;
    else if (coding.withheld) evidence.coding!.telemetryWithheld = coding.withheld;
    const speed = speedTelemetry(cohort);
    if (speed) evidence.speed!.telemetry = speed;
    const cost = costTelemetry(cohort, entry, account);
    if (cost) evidence.cost!.telemetry = cost;
    else if (cohort.completedUsageRuns > 0) {
      evidence.cost!.telemetryWithheld =
        'own completed-task usage exists but no applicable K7 price row proves what it cost';
    }
  }
  return evidence;
}

/**
 * Who is actually being billed for this candidate's runs: the provider that
 * serves it, and the account kind the operator declared for that assistant.
 * `accountKind` absent = unproven, which is NOT a wildcard.
 */
interface AccountIdentity {
  servingProvider: string;
  accountKind?: string;
}

/**
 * Price applicability (§4.4.5). A tariff is evidence about a specific serving
 * provider and, usually, a specific kind of account — an Anthropic API price
 * says nothing about what a Claude subscription run costs. So a row is usable
 * only when it PROVES it applies here:
 *
 *  - `appliesTo` absent → applicability was never established. Not applicable.
 *  - `appliesTo.servingProvider` must equal the provider serving this candidate.
 *  - a row that declares an `accountKind` needs our account kind to be proven
 *    and equal; unknown account kind never matches an account-specific tariff.
 *
 * No applicable row is a valid outcome: the cost dimension then has no prior and
 * no telemetry, which is the honest answer, not a defect.
 */
export function priceApplicability(
  price: { appliesTo?: { servingProvider: string; accountKind?: string } },
  account: AccountIdentity,
): { applicable: boolean; reason: string } {
  const appliesTo = price.appliesTo;
  if (!appliesTo) {
    return { applicable: false, reason: 'the price row declares no appliesTo, so its applicability is not established' };
  }
  if (appliesTo.servingProvider !== account.servingProvider) {
    return {
      applicable: false,
      reason: `the price applies to serving provider ${appliesTo.servingProvider}, not ${account.servingProvider}`,
    };
  }
  if (appliesTo.accountKind !== undefined) {
    if (account.accountKind === undefined) {
      return {
        applicable: false,
        reason: `the price applies only to ${appliesTo.accountKind} accounts and this workspace has not proven its account kind`,
      };
    }
    if (appliesTo.accountKind !== account.accountKind) {
      return {
        applicable: false,
        reason: `the price applies to ${appliesTo.accountKind} accounts, not ${account.accountKind}`,
      };
    }
  }
  return {
    applicable: true,
    reason: `applies to ${appliesTo.servingProvider}${appliesTo.accountKind ? `/${appliesTo.accountKind}` : ''}`,
  };
}

/** Price evidence for the configured serving provider and account. */
export function modelTariff(
  deps: Pick<RecommendModelDeps, "db" | "config" | "now"> & { catalog?: ModelCatalogService },
  assistantId: string,
  provider: string,
  selector: string,
  freshOnly = false,
): ModelPriceView | undefined {
  try {
    const catalog = deps.catalog?.list();
    if (!catalog) return undefined;
    const identity = resolveCandidateIdentity(deps.db, { assistantId, provider, selector, catalog, now: deps.now });
    const entry = catalog.find(model => model.modelKey === identity.resolvedModelKey);
    if (!entry) return undefined;
    const accountKind = deps.config.assistants[assistantId]?.accountKind;
    return applicablePrices(entry, { servingProvider: provider, accountKind }).find(row =>
      !freshOnly || row.freshness === "fresh" || row.freshness === "live");
  } catch {
    return undefined;
  }
}

export function modelPrice(
  deps: Parameters<typeof modelTariff>[0], assistantId: string, provider: string, selector: string,
): ModelPrice | undefined {
  const price = modelTariff(deps, assistantId, provider, selector);
  return price ? { pricingVersion: price.pricingVersion, inputPerMtok: price.inputPerMtok, outputPerMtok: price.outputPerMtok } : undefined;
}

/** Resolve the pinned deployment's tariff and exclude subscription equivalents from USD. */
export function operatorTariff(
  deps: Parameters<typeof modelTariff>[0], assistantId: string, provider: string, selector: string,
): ModelPriceView | undefined {
  const assistant = deps.config.assistants[assistantId];
  if (assistant?.accountKind !== "api") return undefined;
  const model = provider === "bedrock"
    ? (selector === (assistant.options?.qualifier ?? "DEFAULT") ? assistant.costRouting?.servingModel : undefined)
    : selector;
  return model ? modelTariff(deps, assistantId, provider, model, true) : undefined;
}

/**
 * Non-expired price rows proven to apply to this candidate's account, cheapest first. Of several revisions for one
 * account only the newest counts: older ones are history, and the cheapest of them would hide a price increase.
 */
function applicablePrices(entry: ModelCatalogEntry, account: AccountIdentity) {
  const newest = new Map<string, ModelPriceView>();
  for (const p of entry.pricing) {
    const scope = JSON.stringify([p.appliesTo?.servingProvider, p.appliesTo?.accountKind]);
    const held = newest.get(scope);
    if (!held || p.pricingVersion > held.pricingVersion) newest.set(scope, p);
  }
  return [...newest.values()]
    .filter((p) => p.freshness !== 'expired' && priceApplicability(p, account).applicable)
    .sort((a, b) => blendedPrice(a) - blendedPrice(b) || b.pricingVersion.localeCompare(a.pricingVersion));
}

/**
 * On a declared subscription a run has no price, but a dearer model uses the quota up faster. The provider's own API
 * list price then ranks the models (itay, 2026-12-24). It is a prior only: tariffs, budgets and own-run cost still
 * refuse it, because nobody is charged that amount. An undeclared account kind gets nothing.
 */
function quotaPrice(entry: ModelCatalogEntry, account: AccountIdentity): ModelPriceView | undefined {
  return account.accountKind === 'subscription' ? applicablePrices(entry, { ...account, accountKind: 'api' })[0] : undefined;
}

/**
 * The cost PRIOR: K7 price evidence at a fixed reference mix. Artificial
 * Analysis also publishes prices; K8 deliberately does not read them and K13
 * deliberately does not accept them — a benchmark is never price authority.
 */
function priceEvidencePrior(entry: ModelCatalogEntry, account: AccountIdentity): DimensionPrior | undefined {
  // Deterministic pick: cheapest APPLICABLE non-expired row, then pricing
  // version, so two rows for the same model cannot flip the answer run to run.
  const applicable = applicablePrices(entry, account)[0];
  const price = applicable ?? quotaPrice(entry, account);
  if (!price) return undefined;
  const perMtok = blendedPrice(price);
  const normalized = normalizePrice(perMtok);
  if (normalized === undefined) return undefined;
  const provenance: Provenance = {
    ...price.provenance,
    source: COST_PRIOR_SOURCE,
    normalizationVersion: PRICE_NORMALIZATION_VERSION,
  };
  return {
    value: normalized,
    normalizationVersion: PRICE_NORMALIZATION_VERSION,
    provenance,
    freshness: price.freshness,
    raw: {
      metric: `${applicable ? 'blended price' : 'API list price as an estimate of subscription quota use, not a charge,'} at ${COST_REFERENCE_MIX.input}/${COST_REFERENCE_MIX.output} input/output mix (${price.pricingVersion})`,
      value: perMtok,
      unit: `${price.currency}/Mtok`,
    },
  };
}

function blendedPrice(price: { inputPerMtok: number; outputPerMtok: number }): number {
  return COST_REFERENCE_MIX.input * price.inputPerMtok + COST_REFERENCE_MIX.output * price.outputPerMtok;
}

/**
 * The canonical coding metric is `success × test-pass × verification-pass`
 * (kernel-services §4.4.3) and there is no defined partial form of it. Omitting
 * an absent factor from the product is arithmetically identical to asserting it
 * is 1.0 — a perfect test-pass rate for a cohort that never ran a test — so a
 * cohort missing any factor yields NO coding telemetry and names what is
 * missing. The prior then carries the dimension alone, which is exactly what a
 * prior is for.
 */
function codingTelemetry(cohort: ModelCohort): { telemetry: DimensionTelemetry } | { withheld?: string } {
  if (cohort.reliabilityRuns === 0) return {};
  const missing = [
    ...(cohort.testPassRate === undefined ? ['test-pass'] : []),
    ...(cohort.verificationPassRate === undefined ? ['verification-pass'] : []),
  ];
  if (missing.length > 0) {
    return {
      withheld:
        `no coding telemetry: the canonical metric is success × test-pass × verification-pass and this cohort ` +
        `(${cohort.reliabilityRuns} run(s)) has no ${missing.join(' or ')} evidence — a missing factor is never treated as 1.0`,
    };
  }
  return {
    telemetry: {
      value: cohort.successRate * cohort.testPassRate! * cohort.verificationPassRate!,
      n: cohort.reliabilityRuns,
      metric: 'success × test-pass × verification-pass',
      cohort: cohortKey(cohort),
    },
  };
}

/**
 * Own output rate, normalized on the SAME absolute scale as the K8 speed prior
 * so the two are blendable at all. The metric name is explicit that this is a
 * whole-run wall-clock rate, which is not the provider-side generation rate the
 * benchmark measures — the difference is recorded, not hidden.
 */
function speedTelemetry(cohort: ModelCohort): DimensionEvidence['telemetry'] {
  if (cohort.outputRateRuns === 0 || cohort.medianOutputTokensPerSecond === undefined) return undefined;
  const value = normalizeBenchmark({
    value: cohort.medianOutputTokensPerSecond,
    direction: 'higher',
    scaleMax: AA_SPEED_SCALE_MAX,
  });
  if (value === undefined) return undefined;
  return {
    value,
    n: cohort.outputRateRuns,
    metric: `median own output tokens/s over run wall-clock (${cohort.medianOutputTokensPerSecond.toFixed(1)} tok/s)`,
    cohort: cohortKey(cohort),
  };
}

/**
 * Median cost per COMPLETED task: the cohort's own median usage over runs that
 * actually completed, priced with a K7 row proven applicable to this account.
 *
 * The completed-only sample is the point of the metric. A failed, timed-out or
 * cancelled run burns tokens without delivering a task, and a context-yield
 * predecessor is half of one task whose successor is billed again — averaging
 * any of them in would answer a different question than "what does this model
 * cost to finish a task like this?". With no applicable price row there is no
 * cost telemetry at all: an unpriced subscription run has no cost we can
 * honestly state (§4.4.5).
 */
function costTelemetry(
  cohort: ModelCohort,
  entry: ModelCatalogEntry | undefined,
  account: AccountIdentity,
): DimensionEvidence['telemetry'] {
  if (cohort.completedUsageRuns === 0 || !entry) return undefined;
  const price = applicablePrices(entry, account)[0];
  if (!price) return undefined;
  const inputTokens = cohort.medianInputTokens ?? 0;
  const outputTokens = cohort.medianOutputTokens ?? 0;
  if (inputTokens + outputTokens === 0) return undefined;
  const usd = (inputTokens * price.inputPerMtok + outputTokens * price.outputPerMtok) / 1_000_000;
  const value = normalizeTaskCost(usd);
  if (value === undefined) return undefined;
  return {
    value,
    n: cohort.completedUsageRuns,
    metric: `median cost per completed task ($${usd.toFixed(4)} at pricing ${price.pricingVersion}, ${priceApplicability(price, account).reason}; ${TASK_COST_NORMALIZATION_VERSION})`,
    cohort: cohortKey(cohort),
  };
}

function cohortKey(cohort: ModelCohort) {
  return {
    resolvedModelKey: cohort.resolvedModelKey,
    assistantId: cohort.assistantId,
    effort: cohort.effort,
    taskKind: cohort.taskKind,
    harnessMajor: cohort.harnessMajor,
    windowDays: cohort.windowDays,
  };
}

// --- activation -------------------------------------------------------------

/**
 * Assemble the gate's inputs from durable state and evaluate it fail-closed.
 * Every input that cannot be proven is absent, and an absent input fails its
 * gate — so the default, on a workspace that has done nothing, is SHADOW.
 */
function activationGate(
  deps: RecommendModelDeps,
  candidates: ModelCandidateInput[],
  cohorts: Map<string, ModelCohort>,
  at: Date,
) {
  const selection = deps.config.models.selection;
  const atOrAboveK = candidates.filter((c) => {
    const cohort = c.identity.resolvedModelKey
      ? cohorts.get(cohortId(c.assistantId, c.identity.resolvedModelKey, c.identity.effort?.value ?? EFFORT_UNKNOWN))
      : undefined;
    if (!cohort || c.filterFailures.length > 0) return false;
    return (
      cohort.reliabilityRuns >= DIMENSION_K.coding ||
      cohort.outputRateRuns >= DIMENSION_K.speed ||
      cohort.completedUsageRuns >= DIMENSION_K.cost
    );
  }).length;

  const shadowLog = deps.db
    .prepare(
      `SELECT MIN(at) AS since FROM routing_decisions
        WHERE json_extract(explanation, '$.modelRecommendation') IS NOT NULL`,
    )
    .get() as { since: string | null } | undefined;

  return evaluateActivationGate({
    configEnabled: selection.enabled,
    candidatesAtOrAboveK: atOrAboveK,
    ...(shadowLog?.since ? { shadowLogSince: shadowLog.since } : {}),
    ...(selection.shadowReviewedAt ? { shadowReviewedAt: selection.shadowReviewedAt } : {}),
    ...(selection.egressVerifiedAt ? { egressVerifiedAt: selection.egressVerifiedAt } : {}),
    // The audit covers the WHOLE shadow interval the gate is about, from the
    // first recorded recommendation to now — never a recent slice of it.
    hardFilterViolations: countHardFilterViolations(deps.db, shadowLog?.since ?? undefined),
    now: at,
  });
}

/**
 * Audit the shadow log for the one thing that must never have happened: a
 * recommendation naming a candidate that had failed a hard filter. It is
 * impossible by construction (`selectModel` scores only eligible candidates),
 * which is exactly why the gate checks the record rather than trusting the code.
 *
 * EVERY recommendation in the interval is audited. There is no row cap: a cap
 * makes the gate lossy rather than fail-closed — a violation would silently age
 * out of the window it is supposed to disqualify as soon as enough clean
 * decisions were recorded after it. Efficiency comes from doing the whole check
 * in SQL (`json_each` over each recommendation's candidates, no row leaves the
 * database) rather than from looking at fewer rows.
 */
export function countHardFilterViolations(db: Db, since?: string): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS violations FROM routing_decisions rd
        WHERE json_extract(rd.explanation, '$.modelRecommendation.recommended') IS NOT NULL
          AND (? IS NULL OR rd.at >= ?)
          AND NOT EXISTS (
            SELECT 1 FROM json_each(rd.explanation, '$.modelRecommendation.candidates') c
             WHERE json_extract(c.value, '$.label')
                   = json_extract(rd.explanation, '$.modelRecommendation.recommended')
               AND json_array_length(json_extract(c.value, '$.filterFailures')) = 0
          )`,
    )
    .get(since ?? null, since ?? null) as { violations: number };
  return row.violations;
}
