import {
  AA_NORMALIZATION_VERSION,
  freshnessOf,
  normalizeBenchmark,
  type BenchmarkPrior,
  type Provenance,
} from '@agent-plane/core';
import type { CatalogObservation, CatalogSource } from './model-catalog.js';

/**
 * K8 — the ONE external benchmark source: Artificial Analysis.
 *
 * Verified against the current official Data API reference
 * (artificialanalysis.ai/data-api/docs, re-checked 2026-09-09):
 *
 *   - base `https://artificialanalysis.ai/api/v2`
 *   - endpoint `GET /language/models/free` — the versioned, free-tier
 *     language-model list. (The older `/data/llms/models` path is superseded;
 *     the versioned endpoint is what the docs now document and is the one that
 *     promises the fields below.)
 *   - auth: a single `x-api-key` request header (no OAuth, no signing, no body)
 *   - response root: `{ tier, intelligence_index_version, pagination, data[] }`
 *       - `intelligence_index_version` — a number (e.g. 4.1 or 5); the
 *         methodology release every `evaluations.*` index belongs to
 *       - `pagination` — `{ page, page_size, total_pages, has_more }`; the client
 *         follows `has_more` up to `AA_MAX_PAGES` (below)
 *   - per row: stable `id` (join authority — AA states slugs may change),
 *     `slug` (display/diagnostic only), `model_creator { id, name }`,
 *     `release_date` (the MODEL's release date, or null — NOT a benchmark
 *     publication date), `evaluations.artificial_analysis_coding_index`,
 *     `performance.median_output_tokens_per_second` (legacy),
 *     `performance_v3.mean_output_tokens_per_second`
 *   - `evaluations.artificial_analysis_intelligence_index` is the overall score.
 *     AA stopped publishing the coding index with v5 (re-checked 2026-12-23: the
 *     field is always null), so this is the only quality score on the free tier
 *   - the free tier is rate-limited; the effective limit is returned in the
 *     `X-RateLimit-*` response headers and its published value has changed
 *     between AA announcements, so no fixed number is asserted here. This client
 *     issues at most `AA_MAX_PAGES` GET requests per daily refresh and treats a
 *     429 as a classified, non-fatal `rate limited` outcome.
 *   - attribution is required across all tiers: credit Artificial Analysis and
 *     link https://artificialanalysis.ai/ (stored on every row as
 *     `provenance.attribution`).
 *   - the response supplies NO benchmark publication date, so
 *     `benchmark.publishedAt` stays absent, never faked. `release_date` is the
 *     model's own release and rides on `benchmark.modelReleaseDate`, kept
 *     distinct from `publishedAt`. Full notes:
 *     docs/agentic-os-k8-artificial-analysis.md
 *
 * This source receives ONLY `{ fetch }` (I-M3): it structurally cannot see a
 * task, prompt, repository, transcript, usage or routing decision, so none can
 * leak. It supplies PRIOR evidence about model performance only — it never
 * chooses a model, never writes price evidence, never grants availability.
 */

export const AA_BASE = 'https://artificialanalysis.ai/api/v2';
export const AA_ENDPOINT = `${AA_BASE}/language/models/free`;
export const AA_ATTRIBUTION = 'Artificial Analysis — https://artificialanalysis.ai/';
/** Hard cap on paginated requests per refresh — bounds a broken `has_more`. */
export const AA_MAX_PAGES = 20;
/**
 * Legacy `performance` reports speed at AA's default measurement (medium
 * prompt length, ~1k tokens) — the endpoint takes no `prompt_type`, so the
 * configuration is fixed and recorded verbatim, not guessed per row.
 */
export const AA_SPEED_CONFIGURATION = 'prompt_length=medium (AA free-tier default)';
const AA_SPEED_MEASUREMENTS = {
  legacy: {
    metric: 'median_output_tokens_per_second',
    release: 'aa-speed-measurement',
    configuration: AA_SPEED_CONFIGURATION,
  },
  v3: {
    metric: 'mean_output_tokens_per_second',
    release: 'aa-speed-measurement-v3',
    configuration: 'statistic=mean (AA free-tier performance_v3)',
  },
};

/**
 * Fixed absolute scales for `aa-normalization-v1`. Provider-neutral: they are
 * properties of the metric, not of any model. Changing either is a
 * `AA_NORMALIZATION_VERSION` bump.
 */
export const AA_CODING_SCALE_MAX = 100; // the AA coding index is reported 0..100
export const AA_INTELLIGENCE_SCALE_MAX = 100; // the AA intelligence index is reported 0..100
export const AA_SPEED_SCALE_MAX = 200; // output tokens/s that maps to a 1.0 speed prior

/**
 * Grounding diagnostic (§17). Every refresh lists, in its attempt `detail`, up
 * to this many UNMATCHED rows whose creator is Anthropic, as `{ id, slug, name }`
 * plus the distinct creator ids seen. It is the evidence `AA_MODEL_MAP` must be
 * grounded in: the map is edited from this list, never from a guessed slug.
 * 2026-11-19: the first list was cut at 50 and hid 18 of 68 Anthropic rows,
 * including some 5.5 effort rows, so the cap is now 200. Bounded so a large
 * catalog cannot grow the refresh log; no other row field
 * (evaluations, pricing, performance) is ever copied — this is not the payload.
 */
export const AA_DIAGNOSTIC_LIMIT = 200;
/** Per-field cap for a diagnostic string; AA ids/slugs/names are far shorter. */
const AA_DIAGNOSTIC_FIELD_MAX = 120;
/** Distinct Anthropic creator ids recorded (AA may key the creator by UUID). */
const AA_DIAGNOSTIC_CREATOR_IDS_MAX = 5;
const AA_DIAGNOSTIC_CREATOR = 'anthropic';

/**
 * Explicit, reviewable identity mapping (§12, P1-B). AA's STABLE `id` plus its
 * `model_creator.id` is the join authority — AA itself recommends the stable id
 * because slugs drift. A `slug` is kept only for display (`aaSlugHint`) and is
 * NEVER read to join. There is NO fuzzy matching: a row whose `id` is not listed
 * here, or whose creator does not match the listed one, is left unmatched (§13),
 * never attached to a near-named model.
 *
 * AA benchmarks reasoning and effort variants as separate model `id`s.
 * Each reviewed effort row records its configuration on the prior. Variants
 * without a reviewed entry stay unmatched.
 *
 * Every new `aaId` and `aaCreatorId` comes from the refresh grounding list
 * (`AA_DIAGNOSTIC_LIMIT`, K8 doc §17.2). AA's plain 5.5 slug is the max-effort row.
 */
export interface AaModelMapEntry {
  /** AA's stable model `id`. The join authority. */
  aaId: string;
  /** AA's `model_creator.id`. Must also match, or the row is not mapped. */
  aaCreatorId: string;
  /** Reviewed catalog identity — `(provider, modelId)`, never a bare id. */
  provider: string;
  modelId: string;
  /** Display/diagnostic only. Never used to join. */
  aaSlugHint?: string;
  /** Why this AA `(id, creator)` is the same model as this catalog identity,
   *  including the benchmark configuration assumed. */
  evidence: string;
  /**
   * The reasoning-effort configuration AA benchmarked under this id. Set on every
   * 5.x row (AA scores each effort as its own id). It is recorded on the prior
   * (`provenance.benchmark.configuration = "effort=<x>"`). K13 attaches such a
   * prior only to a candidate whose own last-N runs reported that same effort
   * (P1-5, `runs.effort_reported`); otherwise it is withheld (K8 doc §17a).
   * Absent on the older "base configuration" entries.
   */
  effort?: AaEffort;
}
export type AaEffort = 'max' | 'xhigh' | 'high' | 'medium' | 'low';
/**
 * One AA effort row for an Anthropic model (grounded in the refresh lists;
 * `aaCreatorId` is the creator id those lists recorded).
 * The catalog identity is the model the AA row names, with the effort kept on the
 * prior rather than in the identity, so an effort-specific score reaches only a
 * candidate whose runs reported that effort (P1-5; K8 doc §17a).
 */
const AA_ANTHROPIC_CREATOR_ID = 'f0aa413f-e8ae-4fcd-9c48-0e049f4f3128';
function aaEffortRow(aaId: string, slug: string, modelId: string, effort: AaEffort): AaModelMapEntry {
  return {
    aaId,
    aaCreatorId: AA_ANTHROPIC_CREATOR_ID,
    provider: 'anthropic',
    modelId,
    aaSlugHint: slug,
    effort,
    evidence:
      `AA lists this id under its Anthropic creator id as ${slug}, the ${effort}-effort configuration of ${modelId}; ` +
      'copied from a refresh grounding list. The score is recorded with its effort and attaches only to a candidate ' +
      'whose own recent runs reported that same effort.',
  };
}

export const AA_MODEL_MAP: AaModelMapEntry[] = [
  {
    // 4.x has no effort ladder in the list: AA scores 4.5 Sonnet as separate non-reasoning and reasoning rows.
    aaId: '91cb6144-4937-4e4e-aeda-b4341d355c10',
    aaCreatorId: AA_ANTHROPIC_CREATOR_ID,
    provider: 'anthropic',
    modelId: 'claude-sonnet-4-5',
    aaSlugHint: 'claude-4-5-sonnet',
    evidence:
      'AA lists Claude 4.5 Sonnet (Non-reasoning) under this id and its Anthropic creator id; copied from the 2026-11-19 refresh grounding list. ' +
      'Non-reasoning configuration; the reasoning row has its own id (90e078f2-…) and is left unmatched.',
  },
  // Claude Fable 5.1: AA scores each effort as its own id.
  aaEffortRow('3e87c73e-a257-495e-9730-367a66229811', 'claude-fable-5-1', 'claude-fable-5-1', 'max'),
  aaEffortRow('9b166bf3-42db-4f63-8338-1c4a1244ffe8', 'claude-fable-5-1-xhigh', 'claude-fable-5-1', 'xhigh'),
  aaEffortRow('9d7d72cd-d95d-45a0-b109-4ad292c9aabd', 'claude-fable-5-1-high', 'claude-fable-5-1', 'high'),
  aaEffortRow('3b7de71c-e034-4591-8ca6-6b6be2fa471f', 'claude-fable-5-1-medium', 'claude-fable-5-1', 'medium'),
  aaEffortRow('05776db7-f5c0-40f7-b824-079160f8cfa8', 'claude-fable-5-1-low', 'claude-fable-5-1', 'low'),
  // Grounded from the v5 free-tier read, with the effort named by each row.
  aaEffortRow('0c9b4e05-9259-42cc-b40e-d6acbbeaa7e8', 'claude-fable-5-2-medium', 'claude-fable-5-2', 'medium'),
  aaEffortRow('20829974-af06-497e-9f42-77fb958d43b9', 'claude-haiku-5-5-high', 'claude-haiku-5-5', 'high'),
  // Claude Opus 5.5: AA scores each effort as its own id.
  aaEffortRow('2f3c4dc9-a450-4303-8697-0237257cf08f', 'claude-opus-5-5', 'claude-opus-5-5', 'max'),
  aaEffortRow('4416ca93-fde6-4b7b-abbc-3a6be109cc3d', 'claude-opus-5-5-low', 'claude-opus-5-5', 'low'),
  // Claude Opus 5: AA scores each effort as its own id.
  aaEffortRow('b8fc61f7-5e9a-49e6-8547-6ac56db24627', 'claude-opus-5', 'claude-opus-5', 'max'),
  aaEffortRow('1305c921-7aaa-4d6d-99b5-99b3acf15e19', 'claude-opus-5-xhigh', 'claude-opus-5', 'xhigh'),
  aaEffortRow('712be54a-77ae-41b2-9a58-21181479d6ee', 'claude-opus-5-high', 'claude-opus-5', 'high'),
  aaEffortRow('20928ba9-3a3f-415f-9519-b84ff64ecf34', 'claude-opus-5-low', 'claude-opus-5', 'low'),
  // Claude Sonnet 5.5: AA scores each effort as its own id.
  aaEffortRow('b171d979-5ec1-45de-b8b9-db1ee65e77ec', 'claude-sonnet-5-5', 'claude-sonnet-5-5', 'max'),
  aaEffortRow('975aeaef-50bd-4a65-9c73-f1015adcd4d4', 'claude-sonnet-5-5-xhigh', 'claude-sonnet-5-5', 'xhigh'),
  aaEffortRow('268525e2-f873-4178-bc07-e6a0ee1f002d', 'claude-sonnet-5-5-high', 'claude-sonnet-5-5', 'high'),
  aaEffortRow('042e8a37-fcd0-40f4-8f41-99215fb68eda', 'claude-sonnet-5-5-medium', 'claude-sonnet-5-5', 'medium'),
  aaEffortRow('bbc2ffea-cf6b-43be-8c41-1769347e234d', 'claude-sonnet-5-5-low', 'claude-sonnet-5-5', 'low'),
  // Grounded 2026-11-20 (refresh row 239): Opus 5.5 and Opus 5 and Sonnet 5.5 medium rows, one per effort.
  aaEffortRow('ea9e0da6-169f-43c6-92f5-730a10d6ff8d', 'claude-opus-5-5-medium', 'claude-opus-5-5', 'medium'),
  aaEffortRow('f314eade-2232-44bf-a3ab-9b326bc67de6', 'claude-opus-5-5-high', 'claude-opus-5-5', 'high'),
  aaEffortRow('df5bf99d-d228-4715-b41b-19ca86118777', 'claude-opus-5-5-xhigh', 'claude-opus-5-5', 'xhigh'),
  aaEffortRow('ff51be8f-e362-4a7e-9043-687ba15de207', 'claude-opus-5-medium', 'claude-opus-5', 'medium'),
  aaEffortRow('effcd151-7c31-4437-af3d-e88daeae9385', 'claude-sonnet-5-medium', 'claude-sonnet-5', 'medium'),
  // Claude Sonnet 5: AA scores each effort as its own id.
  aaEffortRow('23c86e4a-c769-43c0-a056-79e3cd15834f', 'claude-sonnet-5', 'claude-sonnet-5', 'max'),
  aaEffortRow('99f376bf-cbcb-4124-bf3e-6b0a4e6e9bea', 'claude-sonnet-5-xhigh', 'claude-sonnet-5', 'xhigh'),
  aaEffortRow('ba0224cf-0351-4f56-8508-b3f1a740ae4a', 'claude-sonnet-5-high', 'claude-sonnet-5', 'high'),
  aaEffortRow('142b93bf-09c4-42dc-9c3a-50b1a222cbd4', 'claude-sonnet-5-low', 'claude-sonnet-5', 'low'),
  // Non-reasoning base rows of 4.x models (grounded 2026-11-20, row 239); the reasoning rows stay unmatched.
  {
    aaId: 'f2f60e3a-e5f5-4471-acd2-9f2f29c76007',
    aaCreatorId: AA_ANTHROPIC_CREATOR_ID,
    provider: 'anthropic',
    modelId: 'claude-opus-4-1',
    aaSlugHint: 'claude-4-1-opus',
    evidence: 'AA lists Claude 4.1 Opus (Non-reasoning) under this id and its Anthropic creator id; copied from the 2026-11-20 refresh grounding list. Non-reasoning configuration.',
  },
  {
    aaId: 'c2b1e769-7aee-4669-8076-73918bdebf6c',
    aaCreatorId: AA_ANTHROPIC_CREATOR_ID,
    provider: 'anthropic',
    modelId: 'claude-haiku-4-5',
    aaSlugHint: 'claude-4-5-haiku',
    evidence: 'AA lists Claude 4.5 Haiku (Non-reasoning) under this id and its Anthropic creator id; copied from the 2026-11-20 refresh grounding list. Non-reasoning configuration.',
  },
];

/**
 * A classified source failure. `detail` is a fixed label — never a transport
 * error, response body or the API key, any of which could echo a request or a
 * secret into `model_catalog_refresh` (§3, §16, §23).
 */
export class CatalogSourceError extends Error {
  constructor(readonly detail: string) {
    super(detail);
    this.name = 'CatalogSourceError';
  }
}

interface AaCreator {
  id?: unknown;
  name?: unknown;
  slug?: unknown;
}
interface AaEvaluations {
  artificial_analysis_coding_index?: unknown;
  coding_index?: unknown;
  artificial_analysis_intelligence_index?: unknown;
  [k: string]: unknown;
}
interface AaPerformance {
  median_output_tokens_per_second?: unknown;
  [k: string]: unknown;
}
interface AaRow {
  id?: unknown;
  name?: unknown;
  slug?: unknown;
  release_date?: unknown;
  model_creator?: AaCreator | null;
  evaluations?: AaEvaluations | null;
  performance?: AaPerformance | null;
  performance_v3?: unknown;
  // AA also returns `pricing.*` here. K8 deliberately does not read it:
  // external benchmark price is never price authority (§21).
}
interface AaPagination {
  page?: unknown;
  page_size?: unknown;
  total_pages?: unknown;
  has_more?: unknown;
}
interface AaBody {
  intelligence_index_version?: unknown;
  pagination?: AaPagination | null;
  data?: unknown;
}

const str = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() ? v.trim() : undefined;

const AA_CLAUDE_SLUG = /^claude-(fable|opus|sonnet|haiku)-([5-9])(?:-(\d))?(?:-(low|medium|high|xhigh))?$/;

/**
 * Maps a model released after `AA_MODEL_MAP` was last edited, so a new release
 * needs no code change. Strict on purpose: Anthropic's creator id, a 5.x-or-later
 * slug, AND a display name stating the same family, version and effort. AA's
 * unsuffixed slug is the max-effort row (K8 §17.2 rule 2). Anything else stays
 * unmatched, as before.
 */
function deriveClaudeEntry(id: string, row: AaRow): AaModelMapEntry | undefined {
  if (str(row.model_creator?.id) !== AA_ANTHROPIC_CREATOR_ID) return undefined;
  const slug = str(row.slug);
  const match = slug ? AA_CLAUDE_SLUG.exec(slug) : null;
  if (!slug || !match) return undefined;
  const [, family, major, minor, suffix] = match;
  const effort = (suffix ?? 'max') as AaEffort;
  const version = minor ? `${major}\\.${minor}` : major;
  const name = new RegExp(`^claude ${family} ${version} \\(${effort}[,)]`, 'i');
  if (!name.test(str(row.name) ?? '')) return undefined;
  return aaEffortRow(id, slug, `claude-${family}-${major}${minor ? `-${minor}` : ''}`, effort);
}

/** One unmatched Anthropic row, as recorded in the grounding diagnostic. */
export interface AaUnmatchedRow {
  id: string | null;
  slug: string | null;
  name: string | null;
}

/** A diagnostic-safe copy of a short identifier: printable, single-line, capped. */
function diagField(v: unknown): string | null {
  const s = str(v);
  if (!s) return null;
  // eslint-disable-next-line no-control-regex
  const clean = s.replace(/[\u0000-\u001f\u007f]/g, ' ');
  return clean.length > AA_DIAGNOSTIC_FIELD_MAX ? `${clean.slice(0, AA_DIAGNOSTIC_FIELD_MAX)}…` : clean;
}

/** Is this row's creator Anthropic? AA's `model_creator.id` may be an opaque id,
 *  so the creator's `slug` and `name` are also read — for the DIAGNOSTIC only.
 *  The join itself still requires `model_creator.id === aaCreatorId`. */
function isDiagnosticCreator(row: AaRow): boolean {
  const c = row.model_creator ?? undefined;
  return [c?.id, c?.slug, c?.name].some((v) => str(v)?.toLowerCase() === AA_DIAGNOSTIC_CREATOR);
}

/** Preserve the first usable value across documented fields and existing fallbacks. */
function readMetric(values: unknown[], minimum = -Infinity): number | 'missing' | 'invalid' {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value) && value >= minimum) return value;
  }
  return values.every((value) => value === undefined || value === null) ? 'missing' : 'invalid';
}

/** The coding index, from the documented `evaluations` location (flat fallback for resilience). */
function readCodingIndex(row: AaRow) {
  const evals = row.evaluations ?? undefined;
  return readMetric([
    evals?.artificial_analysis_coding_index,
    evals?.coding_index,
    (row as Record<string, unknown>).artificial_analysis_coding_index,
  ]);
}

/** The overall intelligence index. */
function readIntelligenceIndex(row: AaRow) {
  return readMetric([row.evaluations?.artificial_analysis_intelligence_index]);
}

/** Legacy output speed, from `performance.median_output_tokens_per_second`. */
function readMedianSpeed(row: AaRow) {
  return readMetric([
    row.performance?.median_output_tokens_per_second,
    (row as Record<string, unknown>).median_output_tokens_per_second,
  ], 0);
}

/** The v3 mean is a separate measurement, with no legacy field aliases. */
function readV3MeanSpeed(row: AaRow) {
  const performance = row.performance_v3;
  if (performance === undefined || performance === null) return 'missing';
  if (typeof performance !== 'object' || Array.isArray(performance)) return 'invalid';
  return readMetric([(performance as Record<string, unknown>).mean_output_tokens_per_second], 0);
}

/** The intelligence-index methodology version from the response root. */
function readIndexVersion(body: AaBody): string | undefined {
  const raw = body.intelligence_index_version;
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
  return str(raw);
}

export interface AaSourceOptions {
  /** From `AA_API_KEY` env only — never a config file, never persisted (§3). */
  apiKey: string | undefined;
  now: () => Date;
  /** Test seam: skip the network and parse this single body instead. */
  fixtureBody?: unknown;
}

/**
 * Build the K8 `CatalogSource`. Always safe to register: with no key it records
 * a classified `not configured` refresh attempt and the local catalog is
 * untouched (§3). Pagination and network never run at startup — only inside
 * `modelCatalog.refresh()` (the daily job / explicit refresh route).
 */
export function createArtificialAnalysisSource(opts: AaSourceOptions): CatalogSource {
  return {
    name: 'artificial-analysis',
    async collect(ctx) {
      if (opts.fixtureBody === undefined && !opts.apiKey) {
        throw new CatalogSourceError('not configured');
      }
      // ONE observation time for the whole logical refresh, however many pages.
      const at = opts.now();
      const observedAt = at.toISOString();
      const nowMs = at.getTime();

      if (opts.fixtureBody !== undefined) {
        const parsed = parseAaBody(opts.fixtureBody, observedAt, nowMs);
        return { observations: parsed.observations, detail: parsed.detail };
      }

      const merged: unknown[] = [];
      let indexVersion: unknown;
      let pages = 0;

      for (let page = 1; page <= AA_MAX_PAGES; page += 1) {
        let res: Response;
        try {
          res = await ctx.fetch(`${AA_ENDPOINT}?page=${page}`, {
            method: 'GET',
            headers: { 'x-api-key': opts.apiKey as string, accept: 'application/json' },
          });
        } catch {
          throw new CatalogSourceError('unavailable');
        }
        if (res.status === 401 || res.status === 403) throw new CatalogSourceError('unauthorized');
        if (res.status === 429) throw new CatalogSourceError('rate limited');
        if (!res.ok) throw new CatalogSourceError('unavailable');

        let bodyPage: AaBody;
        try {
          bodyPage = (await res.json()) as AaBody;
        } catch {
          throw new CatalogSourceError('malformed response');
        }
        if (typeof bodyPage !== 'object' || bodyPage === null || !Array.isArray(bodyPage.data)) {
          throw new CatalogSourceError('malformed response');
        }

        merged.push(...bodyPage.data);
        if (page === 1) indexVersion = bodyPage.intelligence_index_version;
        pages += 1;

        const pag = bodyPage.pagination ?? undefined;
        if (!pag || pag.has_more !== true) break;
      }

      const parsed = parseAaBody({ intelligence_index_version: indexVersion, data: merged }, observedAt, nowMs);
      return { observations: parsed.observations, detail: `${pages} page(s); ${parsed.detail}` };
    },
  };
}

/**
 * Deterministic parse + normalize of one (already-paginated) response body.
 * Returns the mapped observations and a diagnostic count (§13) — unmapped AA
 * models are skipped, never guessed onto a catalog entry. The count line also
 * carries the bounded Anthropic grounding list (§17, `AA_DIAGNOSTIC_LIMIT`),
 * returned structured as `unmatchedAnthropic` too.
 */
export function parseAaBody(
  body: unknown,
  observedAt: string,
  nowMs: number,
): {
  observations: CatalogObservation[];
  detail: string;
  unmatchedAnthropic: { total: number; creatorIds: string[]; rows: AaUnmatchedRow[] };
} {
  if (typeof body !== 'object' || body === null || !Array.isArray((body as AaBody).data)) {
    throw new CatalogSourceError('malformed response');
  }
  const bodyObj = body as AaBody;
  const rows = bodyObj.data as unknown[];
  const release = readIndexVersion(bodyObj);
  const byId = new Map(AA_MODEL_MAP.map((m) => [m.aaId, m]));

  const observations: CatalogObservation[] = [];
  const byModel = new Map<string, CatalogObservation>();
  let mapped = 0;
  let unknownId = 0;
  let creatorMismatch = 0;
  let noId = 0;
  let noRelease = 0;
  let matchedWithoutPriors = 0;
  const noPriorReasons = {
    coding: { missing: 0, invalid: 0, noBenchmarkRelease: 0 },
    general: { missing: 0, invalid: 0, noBenchmarkRelease: 0 },
    speed: { missing: 0, invalid: 0 },
    speedV3: { missing: 0, invalid: 0 },
  };
  const diagRows: AaUnmatchedRow[] = [];
  const diagCreatorIds: string[] = [];
  let diagTotal = 0;
  /** Record an unmatched row in the grounding diagnostic iff its creator is Anthropic. */
  const noteUnmatched = (row: AaRow) => {
    if (!isDiagnosticCreator(row)) return;
    diagTotal += 1;
    const creatorId = diagField(row.model_creator?.id);
    if (creatorId && !diagCreatorIds.includes(creatorId) && diagCreatorIds.length < AA_DIAGNOSTIC_CREATOR_IDS_MAX) {
      diagCreatorIds.push(creatorId);
    }
    if (diagRows.length < AA_DIAGNOSTIC_LIMIT) {
      diagRows.push({ id: diagField(row.id), slug: diagField(row.slug), name: diagField(row.name) });
    }
  };

  for (const raw of rows) {
    if (typeof raw !== 'object' || raw === null) continue;
    const row = raw as AaRow;

    // Join on the STABLE id only. No id → cannot join (never fall back to slug).
    const id = str(row.id);
    if (!id) {
      noId += 1;
      noteUnmatched(row);
      continue;
    }
    const reviewed = byId.get(id);
    const target = reviewed ?? deriveClaudeEntry(id, row);
    if (!target) {
      unknownId += 1;
      noteUnmatched(row);
      continue;
    }
    // Creator must also match: an id collision alone must never map (P1-B).
    const creatorId = str(row.model_creator?.id);
    if (creatorId !== target.aaCreatorId) {
      creatorMismatch += 1;
      noteUnmatched(row);
      continue;
    }

    const slug = str(row.slug);
    const modelReleaseDate = str(row.release_date); // the MODEL's release, not the benchmark's
    const priors: BenchmarkPrior[] = [];

    // --- coding and general: versioned by the intelligence-index release (§7)
    const codingRaw = readCodingIndex(row);
    const generalRaw = readIntelligenceIndex(row);
    if (!release && (typeof codingRaw === 'number' || typeof generalRaw === 'number')) noRelease += 1;
    for (const [dimension, value, scaleMax] of [
      ['coding', codingRaw, AA_CODING_SCALE_MAX],
      ['general', generalRaw, AA_INTELLIGENCE_SCALE_MAX],
    ] as const) {
      if (typeof value !== 'number' || !release) continue;
      const normalized = normalizeBenchmark({ value, direction: 'higher', scaleMax });
      if (normalized !== undefined) {
        priors.push(indexPrior(dimension, id, slug, value, normalized, release, modelReleaseDate, observedAt, nowMs, target.effort));
      }
    }

    // --- speed: identified by its measurement configuration, not the index --
    const speedMedian = readMedianSpeed(row);
    const speedMean = readV3MeanSpeed(row);
    const speedRaw = typeof speedMedian === 'number' ? speedMedian : speedMean;
    if (typeof speedRaw === 'number') {
      const normalized = normalizeBenchmark({ value: speedRaw, direction: 'higher', scaleMax: AA_SPEED_SCALE_MAX });
      if (normalized !== undefined) {
        const measurement = typeof speedMedian === 'number' ? 'legacy' : 'v3';
        priors.push(speedPrior(id, slug, speedRaw, normalized, measurement, modelReleaseDate, observedAt, nowMs, target.effort));
      }
    }

    if (priors.length === 0) {
      // Keep the legacy rollup and expose this subset separately. Each row
      // contributes one reason per dimension and a v3 reason, with no source
      // values recorded.
      matchedWithoutPriors += 1;
      const indexReason = (value: number | 'missing' | 'invalid') =>
        typeof value === 'number' ? (release ? 'invalid' : 'noBenchmarkRelease') : value;
      noPriorReasons.coding[indexReason(codingRaw)] += 1;
      noPriorReasons.general[indexReason(generalRaw)] += 1;
      noPriorReasons.speed[speedMedian === 'missing' && speedMean === 'missing' ? 'missing' : 'invalid'] += 1;
      noPriorReasons.speedV3[speedMean === 'missing' ? 'missing' : 'invalid'] += 1;
      continue;
    }
    mapped += 1;
    // The catalog keeps ONE evidence row per (provider, model, source), so several AA
    // rows for one model (its efforts) must arrive as one observation carrying all
    // their priors; a second observation would silently replace the first.
    const key = `${target.provider}\u0000${target.modelId}`;
    const existing = byModel.get(key);
    if (existing) {
      if (!reviewed) existing.establishes = true;
      existing.benchmarks!.push(...priors);
      continue;
    }
    const obs: CatalogObservation = {
      modelId: target.modelId,
      provider: target.provider,
      // Entry-level provenance mirrors the priors' — but this observation never
      // establishes an entry (the catalog service guards external-benchmark
      // rows), so this is only carried for the unmerged evidence row.
      provenance: priors[0]!.provenance,
      benchmarks: priors,
      ...(reviewed ? {} : { establishes: true }),
    };
    byModel.set(key, obs);
    observations.push(obs);
  }

  const parts = [`${mapped} mapped`, `${unknownId + matchedWithoutPriors} unmatched`];
  if (creatorMismatch) parts.push(`${creatorMismatch} creator-mismatch`);
  if (noId) parts.push(`${noId} no-id`);
  if (noRelease) parts.push(`${noRelease} index priors skipped (no benchmark release)`);
  let detail = `${rows.length} rows: ${parts.join(', ')}`;
  if (matchedWithoutPriors > 0) {
    detail += `; ${unknownId} unknown-id, ${matchedWithoutPriors} matched-without-priors (included in unmatched) ` +
      `reasons=${JSON.stringify(noPriorReasons)}`;
  }
  if (diagTotal > 0) {
    // Grounding list (§17): ids/slugs/names only, bounded — never the payload.
    detail +=
      `; anthropic unmatched ${diagTotal} (listed ${diagRows.length}, cap ${AA_DIAGNOSTIC_LIMIT})` +
      ` creatorIds=${JSON.stringify(diagCreatorIds)} rows=${JSON.stringify(diagRows)}`;
  }
  return {
    observations,
    detail,
    unmatchedAnthropic: { total: diagTotal, creatorIds: diagCreatorIds, rows: diagRows },
  };
}

function indexPrior(
  dimension: 'coding' | 'general',
  aaId: string,
  aaSlug: string | undefined,
  value: number,
  normalized: number,
  release: string,
  modelReleaseDate: string | undefined,
  observedAt: string,
  nowMs: number,
  effort?: AaEffort,
): BenchmarkPrior {
  const provenance: Provenance = {
    source: 'external:artificial-analysis',
    tier: 'external-benchmark',
    observedAt,
    benchmark: {
      release: `intelligence-index-${release}`,
      ...(effort ? { configuration: `effort=${effort}` } : {}),
      category: dimension,
      ...(aaSlug ? { sourceSlug: aaSlug } : {}),
      ...(modelReleaseDate ? { modelReleaseDate } : {}),
    },
    normalizationVersion: AA_NORMALIZATION_VERSION,
    attribution: AA_ATTRIBUTION,
  };
  return {
    dimension,
    normalized,
    raw: { metric: dimension === 'coding' ? 'artificial_analysis_coding_index' : 'artificial_analysis_intelligence_index', value, unit: 'index-0-100' },
    sourceModelId: aaId,
    normalizationVersion: AA_NORMALIZATION_VERSION,
    provenance,
    freshness: freshnessOf(observedAt, 'external-benchmark', nowMs),
  };
}

function speedPrior(
  aaId: string,
  aaSlug: string | undefined,
  value: number,
  normalized: number,
  measurement: keyof typeof AA_SPEED_MEASUREMENTS,
  modelReleaseDate: string | undefined,
  observedAt: string,
  nowMs: number,
  effort?: AaEffort,
): BenchmarkPrior {
  const { metric, release, configuration } = AA_SPEED_MEASUREMENTS[measurement];
  const provenance: Provenance = {
    source: 'external:artificial-analysis',
    tier: 'external-benchmark',
    observedAt,
    benchmark: {
      release,
      configuration: effort ? `${configuration}; effort=${effort}` : configuration,
      category: 'speed',
      ...(aaSlug ? { sourceSlug: aaSlug } : {}),
      ...(modelReleaseDate ? { modelReleaseDate } : {}),
    },
    normalizationVersion: AA_NORMALIZATION_VERSION,
    attribution: AA_ATTRIBUTION,
  };
  return {
    dimension: 'speed',
    normalized,
    raw: { metric, value, unit: 'tokens/second' },
    sourceModelId: aaId,
    normalizationVersion: AA_NORMALIZATION_VERSION,
    provenance,
    freshness: freshnessOf(observedAt, 'external-benchmark', nowMs),
  };
}
