import { createHash } from 'node:crypto';
import {
  CATALOG_NORMALIZATION_VERSION,
  EVIDENCE_PRIORITY,
  freshnessOf,
  modelKey,
} from '@agent-plane/core';
import type {
  AssistantId,
  Attributed,
  BenchmarkPrior,
  CapabilityManifest,
  EvidenceSource,
  ExternalEvidenceSource,
  Freshness,
  ModelCatalogEntry,
  ModelPriceEvidence,
  ModelPriceProposal,
  ModelPriceView,
  Provenance,
} from '@agent-plane/core';
import type { Db } from '../db/index.js';
import type { Registry } from './registry.js';

/**
 * M12 model catalog (K7). Local-first: every source below reads evidence that
 * already exists on this machine — provider discovery manifests, this
 * workspace's own runs, and a versioned manual price snapshot. Network sources
 * are a seam (`CatalogSource`) so K8 can add them without reopening this file;
 * a source failure is recorded and never blocks routing (I-M3).
 *
 * Identity here is (provider, model id), never the model id alone: `default` is
 * a real model id for both Codex (openai) and Cursor, and one provider's
 * evidence must never land on the other's model.
 *
 * NOT implemented here, deliberately: benchmark ingestion (K8) and any scoring
 * or model selection (K13). This module answers "what do we know about this
 * model, and how do we know it" — nothing chooses a model from it.
 */

/** Bumped when the merge/normalization of catalog facts changes. */
export const CATALOG_REVISION = '2026-09-08.2';

export interface CatalogObservation {
  modelId: string;
  provider: string;
  displayName?: string;
  aliases?: string[];
  contextWindowTokens?: number;
  maxOutputTokens?: number;
  capabilities?: Record<string, boolean | number | string>;
  status?: ModelCatalogEntry['status'];
  provenance: Provenance;
  pricing?: ModelPriceEvidence[];
  /**
   * External benchmark priors (K8). An observation carrying these has
   * `provenance.tier === 'external-benchmark'`; the merge NEVER lets it
   * establish an entry or fill an identity/price gap — it only attaches priors
   * to an entry a stronger source already established (§13, §14).
   */
  benchmarks?: BenchmarkPrior[];
  /**
   * A release the benchmark list shows before any local source does. It may
   * create a catalog entry, which grants no availability and no price.
   */
  establishes?: boolean;
}

/** One stored evidence row, as `GET /api/models/:id` returns it unmerged. */
export interface CatalogEvidenceRow {
  provider: string;
  modelId: string;
  source: EvidenceSource | ExternalEvidenceSource;
  tier: Provenance['tier'];
  observedAt: string;
  freshness: Freshness;
  catalogRevision: string;
  observation: CatalogObservation;
}

/**
 * A catalog evidence source. `collect` receives ONLY a transport — no task,
 * prompt, repository or usage content is available to it, so none can be sent
 * (I-M3). Sources must not throw for network failure; they may, and refresh
 * classifies it.
 */
export interface CatalogSource {
  name: string;
  /**
   * Returns observations, optionally with a fixed `detail` string for the
   * refresh log (e.g. a mapped/unmatched count — §13). `detail` must never
   * contain a transport error, response body or credential.
   */
  collect(ctx: { fetch: typeof globalThis.fetch }): Promise<CatalogObservation[] | { observations: CatalogObservation[]; detail?: string; prices?: PriceReading }>;
}

/** One model's list price as the provider's page states it, USD per million tokens. */
export interface OfficialPrice {
  modelId: string;
  inputPerMtok: number;
  outputPerMtok: number;
  cacheReadPerMtok: number;
  cacheWritePerMtok: number;
  /** Said when the page prices the model in a way one row cannot hold. */
  note?: string;
}

/** A provider's price list as last read. Never a price by itself: a person approves each difference. */
export interface PriceReading {
  provider: string;
  sourceUrl: string;
  readAt: string;
  prices: OfficialPrice[];
}

/** Deterministic conflict rank. External benchmark priors always rank last: they
 * fill nothing on the entry and never override a provider fact (§14). */
const CATALOG_SOURCE_PRIORITY: Record<EvidenceSource | ExternalEvidenceSource, number> = {
  ...EVIDENCE_PRIORITY,
  'external:artificial-analysis': 0,
  'external:vals-ai': 0,
};

export interface RefreshAttempt {
  source: string;
  status: 'ok' | 'failed';
  entries: number;
  detail?: string;
}

/**
 * Manually transcribed list prices. `tier: "manual"` is the honest label: these
 * were copied from published pricing pages by a human, not fetched from a
 * provider API. They are EVIDENCE, not an enforcement tariff — see
 * `session-runner`'s bounded-cost rejection and standing deferral #3.
 *
 * Revisions are append-only: a new revision is a new entry in
 * `PRICE_SEED_REVISIONS`, and an older one stays, so a record priced under it
 * keeps a price row to point at (`model_prices` is keyed by pricing version).
 * Only aliases, which are not price history, move to the current revision.
 */
export const PRICE_SEED_VERSION = '2026-10-30';
/**
 * When the current snapshot was transcribed — a fixed historical fact, NOT the
 * time of the refresh that loaded it. Re-running refresh in 2027 must not make a
 * 2026 price look freshly observed; only a newer price revision with its own
 * evidence row can do that.
 */
export const PRICE_SEED_OBSERVED_AT = '2026-10-30T00:00:00.000Z';
/** The 2026-12-23 revisions: the 5.6 models and Fable 5.2, the 2026-10-30 models read again, and Haiku 5.5 at its upper tier. */
export const PRICE_SEED_2026_12_23 = '2026-12-23';

type SeedEntry = { modelId: string; provider: string; aliases?: string[]; price: Omit<ModelPriceEvidence, 'provenance' | 'pricingVersion'> };
interface PriceSeedRevision {
  version: string;
  observedAt: string;
  /** The pricing page the numbers were read from. */
  source: string;
  entries: SeedEntry[];
}

const ANTHROPIC_API = { servingProvider: 'anthropic', accountKind: 'api' } as const;
const anthropic = (modelId: string, inputPerMtok: number, outputPerMtok: number, cacheReadPerMtok: number, cacheWritePerMtok: number, aliases?: string[]): SeedEntry => ({
  modelId, provider: 'anthropic', aliases,
  price: { inputPerMtok, outputPerMtok, cacheReadPerMtok, cacheWritePerMtok, currency: 'USD', appliesTo: { ...ANTHROPIC_API } },
});

/**
 * `cacheWritePerMtok` is the 5-minute cache write; `cacheReadPerMtok` is "cache
 * hits and refreshes". Oldest first.
 *
 * 2026-10-30 deliberately leaves unpriced:
 * - `claude-haiku-5-5`: its price depends on prompt length (up to / over 100,000
 *   tokens) and `ModelPriceEvidence` has no tier, so one row would misprice one
 *   of the two. (2026-12-23 prices it at the upper tier as a bound; see below.)
 * - Codex (`openai:default`): the adapter advertises `default` and reports no
 *   resolved model, and the CLI picks "a recommended model" when config.toml
 *   names none (developers.openai.com/codex/models). There is no model id a
 *   price could bind to.
 *
 * The `opus` and `sonnet` aliases follow the Claude Code CLI: since v2.1.280
 * `opus` resolves to Opus 5.5 and since v2.1.284 `sonnet` to Sonnet 5.5 on the
 * Anthropic API (code.claude.com/docs/en/model-config, alias changelog), and
 * 2.1.357 resolves both to the 5.6 models. An older CLI resolves them to older
 * models, so an alias is a lookup convenience
 * here and never prices a run: prices bind to the served model id.
 */
const PRICE_SEED_REVISIONS: PriceSeedRevision[] = [
  {
    version: '2026-09-08',
    observedAt: '2026-09-08T00:00:00.000Z',
    source: 'the published provider pricing page',
    entries: [
      anthropic('claude-opus-4-1', 15, 75, 1.5, 18.75),
      anthropic('claude-sonnet-4-5', 3, 15, 0.3, 3.75),
    ],
  },
  {
    version: PRICE_SEED_VERSION,
    observedAt: PRICE_SEED_OBSERVED_AT,
    source: 'https://platform.claude.com/docs/en/about-claude/pricing',
    entries: [
      anthropic('claude-fable-5-1', 10, 50, 0.25, 12.5),
      anthropic('claude-opus-5-5', 4, 20, 0.2, 5),
      anthropic('claude-opus-5', 5, 25, 0.5, 6.25),
      anthropic('claude-sonnet-5-5', 2, 10, 0.1, 2.5),
      anthropic('claude-sonnet-5', 2, 10, 0.2, 2.5),
      anthropic('claude-haiku-4-5', 1, 5, 0.1, 1.25),
      // The dated snapshot `claude-haiku-4-5` points to; a provider can report either.
      anthropic('claude-haiku-4-5-20251001', 1, 5, 0.1, 1.25),
    ],
  },
  {
    // The models released since the 2026-10-30 snapshot, then that snapshot's own models, read again and
    // unchanged: a manual price expires after 60 days, so those rows end on 2026-12-29. The aliases moved here:
    // Claude Code 2.1.357 serves `opus` as Opus 5.6 and `sonnet` as Sonnet 5.6 (observed 2026-12-23).
    version: '2026-12-23',
    observedAt: '2026-12-23T00:00:00.000Z',
    source: 'https://platform.claude.com/docs/en/about-claude/pricing',
    entries: [
      anthropic('claude-fable-5-2', 8, 40, 0.2, 10),
      anthropic('claude-opus-5-6', 4, 20, 0.2, 5, ['opus']),
      anthropic('claude-sonnet-5-6', 2, 10, 0.1, 2.5, ['sonnet']),
      anthropic('claude-fable-5-1', 10, 50, 0.25, 12.5),
      anthropic('claude-opus-5-5', 4, 20, 0.2, 5),
      anthropic('claude-opus-5', 5, 25, 0.5, 6.25),
      anthropic('claude-sonnet-5-5', 2, 10, 0.1, 2.5),
      anthropic('claude-sonnet-5', 2, 10, 0.2, 2.5),
      anthropic('claude-haiku-4-5', 1, 5, 0.1, 1.25),
      anthropic('claude-haiku-4-5-20251001', 1, 5, 0.1, 1.25),
    ],
  },
  {
    // Haiku 5.5 is priced by prompt length and a price row has no tier. The row records the
    // over-100,000-token tier as an upper bound: it never undercounts, and it overstates a
    // shorter run up to 5x (the lower tier is $0.10 / $0.50 / $0.01 / $0.125).
    version: PRICE_SEED_2026_12_23,
    observedAt: '2026-12-23T00:00:00.000Z',
    source: 'https://platform.claude.com/docs/en/about-claude/pricing (Haiku 5.5 over-100k-token tier, an upper bound that overstates shorter prompts)',
    entries: [
      // The alias stops the advertised `haiku` selector from passing as a model id of its own.
      anthropic('claude-haiku-5-5', 0.5, 2.5, 0.05, 0.625, ['haiku']),
    ],
  },
];

const PRICE_KEYS = ['inputPerMtok', 'outputPerMtok', 'cacheReadPerMtok', 'cacheWritePerMtok'] as const;
/** The rule the benchmark list uses for a release no local source has met: Claude 5 and later. */
const isCurrentGeneration = (modelId: string): boolean => Number(/^claude-[a-z]+-(\d+)/.exec(modelId)?.[1] ?? 0) >= 5;

const nowIso = (now: () => Date): string => now().toISOString();

/**
 * A safe, fixed failure label. A source may attach its own via a `detail`
 * string property (see `CatalogSourceError`); anything else collapses to a
 * generic label so a raw transport error — which can echo the request URL,
 * headers or a credential — is never written to `model_catalog_refresh`.
 */
const SAFE_DETAIL_LABELS = new Set(['not configured', 'unauthorized', 'unavailable', 'rate limited', 'malformed response']);
function classifiedDetail(err: unknown): string {
  if (err && typeof err === 'object' && 'detail' in err) {
    const d = (err as { detail: unknown }).detail;
    if (typeof d === 'string' && SAFE_DETAIL_LABELS.has(d)) return d;
  }
  return 'source unavailable';
}

/** Manifest evidence describes how the adapter learned its model list. */
function tierFor(source: EvidenceSource): Provenance['tier'] {
  if (source === 'provider-api') return 'provider-official';
  if (source === 'runtime-probe') return 'measured-own';
  return 'manual';
}

/** A merged field keeps the provenance of the source that actually supplied it. */
function attribute<T>(value: T | undefined, provenance: Provenance): Attributed<T> | undefined {
  return value === undefined ? undefined : { value, provenance };
}

export class ModelCatalogService {
  /** Cold-start hydration runs at most once per process (see `list`). */
  private hydrated = false;

  constructor(
    private db: Db,
    private registry: Registry,
    private now: () => Date = () => new Date(),
    /** Network / external sources. Empty at K7 — the seam K8 plugs into. */
    private sources: CatalogSource[] = [],
    private fetchImpl: typeof globalThis.fetch = globalThis.fetch,
  ) {}

  /**
   * Re-derive the evidence that already exists on this machine. Synchronous, no
   * network, no external source: safe to run on a cold read so the catalog is
   * populated as soon as provider discovery is, without the operator having to
   * know they must press Refresh first. Split from `refresh` deliberately —
   * startup must never wait on a K8 source.
   */
  refreshLocalEvidence(): RefreshAttempt[] {
    const attempts: RefreshAttempt[] = [];
    const run = (name: string, collect: () => CatalogObservation[]): void => {
      const startedAt = nowIso(this.now);
      try {
        const observations = collect();
        this.store(observations);
        attempts.push({ source: name, status: 'ok', entries: observations.length });
        this.recordAttempt(name, 'ok', observations.length, undefined, startedAt);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        attempts.push({ source: name, status: 'failed', entries: 0, detail });
        this.recordAttempt(name, 'failed', 0, detail, startedAt);
      }
    };

    run('provider-discovery', () => this.discoveryObservations());
    run('observed-runs', () => this.observedRunObservations());
    run('price-seed', () => this.priceSeedObservations());
    this.hydrated = true;
    return attempts;
  }

  /**
   * Local evidence plus any registered external source. Never throws: a failing
   * source is recorded in `model_catalog_refresh` and the previously stored rows
   * stay readable under the freshness policy.
   */
  async refresh(held: () => boolean = () => false): Promise<RefreshAttempt[]> {
    const attempts = this.refreshLocalEvidence();

    for (const source of this.sources) {
      if (held()) break; // the workspace was closed: no further source is asked
      const startedAt = nowIso(this.now);
      try {
        const result = await source.collect({ fetch: this.fetchImpl });
        const observations = Array.isArray(result) ? result : result.observations;
        const okDetail = Array.isArray(result) ? undefined : result.detail;
        const reading = Array.isArray(result) ? undefined : result.prices;
        const entries = observations.length + (reading?.prices.length ?? 0);
        this.store(observations);
        if (reading) this.storeReading(reading);
        attempts.push({ source: source.name, status: 'ok', entries, detail: okDetail });
        this.recordAttempt(source.name, 'ok', entries, okDetail, startedAt);
      } catch (err) {
        // A source may hand us a fixed classification label (`CatalogSourceError`);
        // otherwise a generic one. NEVER the raw transport error — it can echo the
        // request or a credential (§3, §16).
        const label = classifiedDetail(err);
        const detail = `${source.name}: ${label}`;
        attempts.push({ source: source.name, status: 'failed', entries: 0, detail });
        this.recordAttempt(source.name, 'failed', 0, detail, startedAt);
      }
    }
    return attempts;
  }

  /**
   * Merged catalog, one entry per (provider, model id). Higher-priority evidence
   * establishes the entry; weaker evidence fills only the gaps it left, and each
   * filled field keeps the provenance of the source that supplied it.
   */
  list(): ModelCatalogEntry[] {
    this.hydrateOnce();
    const rows = this.db
      .prepare('SELECT provider, model_id, source, tier, observed_at, catalog_revision, entry_json FROM model_catalog')
      .all() as Array<{ provider: string; model_id: string; source: EvidenceSource | ExternalEvidenceSource; tier: Provenance['tier']; observed_at: string; catalog_revision: string; entry_json: string }>;
    const prices = this.pricesByModel();
    const availability = this.availabilityFromDiscovery();
    const nowMs = this.now().getTime();

    const byModel = new Map<string, ModelCatalogEntry>();
    const ranked = [...rows].sort((a, b) =>
      CATALOG_SOURCE_PRIORITY[b.source] - CATALOG_SOURCE_PRIORITY[a.source] || b.observed_at.localeCompare(a.observed_at));
    for (const row of ranked) {
      const observed = JSON.parse(row.entry_json) as CatalogObservation;
      const key = modelKey(row.provider, row.model_id);

      // External benchmark priors (K8): they never establish an entry, never
      // fill an identity/price gap. Attach to an entry a stronger source already
      // built; drop silently if none — a prior is not catalog availability (§13,
      // §14). Ranked last, so `existing` is fully built by now.
      if (row.tier === 'external-benchmark') {
        let entry = byModel.get(key);
        if (!entry && observed.establishes) {
          entry = {
            schemaVersion: 2,
            modelKey: key,
            modelId: row.model_id,
            provider: row.provider,
            aliases: [],
            pricing: prices.get(key) ?? [],
            availableVia: availability.get(key) ?? [],
            status: 'unknown',
            provenance: {
              source: row.source, tier: row.tier, observedAt: row.observed_at,
              normalizationVersion: CATALOG_NORMALIZATION_VERSION, attribution: observed.provenance.attribution,
            },
            freshness: freshnessOf(row.observed_at, row.tier, nowMs),
            catalogRevision: row.catalog_revision,
          };
          byModel.set(key, entry);
        }
        if (!entry || !observed.benchmarks?.length) continue;
        entry.benchmarkPriors = [
          ...(entry.benchmarkPriors ?? []),
          ...observed.benchmarks.map((p) => ({
            ...p,
            freshness: freshnessOf(p.provenance.observedAt, 'external-benchmark', nowMs),
          })),
        ];
        continue;
      }

      const provenance: Provenance = {
        source: row.source, tier: row.tier, observedAt: row.observed_at,
        normalizationVersion: CATALOG_NORMALIZATION_VERSION, attribution: observed.provenance.attribution,
      };
      const existing = byModel.get(key);
      if (!existing) {
        byModel.set(key, {
          schemaVersion: 2,
          modelKey: key,
          modelId: row.model_id,
          provider: row.provider,
          displayName: attribute(observed.displayName, provenance),
          aliases: (observed.aliases ?? []).map((value) => ({ value, provenance })),
          contextWindowTokens: attribute(observed.contextWindowTokens, provenance),
          maxOutputTokens: attribute(observed.maxOutputTokens, provenance),
          capabilities: attribute(observed.capabilities, provenance),
          pricing: prices.get(key) ?? [],
          availableVia: availability.get(key) ?? [],
          status: observed.status ?? 'unknown',
          provenance,
          freshness: freshnessOf(row.observed_at, row.tier, nowMs),
          catalogRevision: row.catalog_revision,
        });
        continue;
      }
      // Weaker evidence only fills gaps the stronger source left empty — and the
      // filled field carries THIS row's provenance, not the entry's.
      existing.displayName ??= attribute(observed.displayName, provenance);
      existing.contextWindowTokens ??= attribute(observed.contextWindowTokens, provenance);
      existing.maxOutputTokens ??= attribute(observed.maxOutputTokens, provenance);
      existing.capabilities ??= attribute(observed.capabilities, provenance);
      for (const value of observed.aliases ?? []) {
        if (!existing.aliases.some((a) => a.value === value)) existing.aliases.push({ value, provenance });
      }
    }
    return [...byModel.values()].sort((a, b) => a.modelKey.localeCompare(b.modelKey));
  }

  /**
   * Resolve a public identifier to exactly ONE entry. Accepted forms, in order:
   * `provider:modelId`, a bare model id, a known alias. A bare id or alias that
   * several providers claim is ambiguous — the caller gets the candidates and no
   * entry, because picking one of them would attribute a provider's evidence to
   * a model it never described.
   */
  resolve(ref: string): { entry?: ModelCatalogEntry; candidates: ModelCatalogEntry[] } {
    const entries = this.list();
    const byKey = entries.filter((e) => e.modelKey === ref);
    const byId = byKey.length ? byKey : entries.filter((e) => e.modelId === ref);
    const matched = byId.length ? byId : entries.filter((e) => e.aliases.some((a) => a.value === ref));
    return { entry: matched.length === 1 ? matched[0] : undefined, candidates: matched };
  }

  /** The stored rows behind a merged entry, unflattened (canonical API contract). */
  evidenceFor(entry: ModelCatalogEntry): CatalogEvidenceRow[] {
    const nowMs = this.now().getTime();
    const rows = this.db
      .prepare('SELECT provider, model_id, source, tier, observed_at, catalog_revision, entry_json FROM model_catalog WHERE provider = ? AND model_id = ?')
      .all(entry.provider, entry.modelId) as Array<{ provider: string; model_id: string; source: EvidenceSource | ExternalEvidenceSource; tier: Provenance['tier']; observed_at: string; catalog_revision: string; entry_json: string }>;
    return rows
      .map((row) => ({
        provider: row.provider,
        modelId: row.model_id,
        source: row.source,
        tier: row.tier,
        observedAt: row.observed_at,
        freshness: freshnessOf(row.observed_at, row.tier, nowMs),
        catalogRevision: row.catalog_revision,
        observation: JSON.parse(row.entry_json) as CatalogObservation,
      }))
      .sort((a, b) => CATALOG_SOURCE_PRIORITY[b.source] - CATALOG_SOURCE_PRIORITY[a.source] || b.observedAt.localeCompare(a.observedAt));
  }

  refreshes(limit = 20): Array<{ source: string; status: string; entries: number; detail: string | null; startedAt: string; finishedAt: string }> {
    return (this.db
      .prepare('SELECT source, status, entries, detail, started_at, finished_at FROM model_catalog_refresh ORDER BY id DESC LIMIT ?')
      .all(limit) as Array<{ source: string; status: string; entries: number; detail: string | null; started_at: string; finished_at: string }>)
      .map((r) => ({ source: r.source, status: r.status, entries: r.entries, detail: r.detail, startedAt: r.started_at, finishedAt: r.finished_at }));
  }

  // --- price proposals ----------------------------------------------------

  /**
   * What the last reading of a provider's price page would change here: a price that differs, a model with no price,
   * or an unchanged price whose record is past its fresh period and would expire. Computed on read, so it is always
   * against the prices in force. A reading over a week old, or older than the price it would replace, proposes nothing.
   */
  priceProposals(): ModelPriceProposal[] {
    const nowMs = this.now().getTime();
    const readings = this.db.prepare('SELECT provider, source_url, read_at, prices_json FROM model_price_readings ORDER BY provider')
      .all() as Array<{ provider: string; source_url: string; read_at: string; prices_json: string }>;
    if (!readings.length) return [];
    const entries = this.list();
    return readings.flatMap((reading) => {
      const age = freshnessOf(reading.read_at, 'provider-official', nowMs);
      if (age !== 'live' && age !== 'fresh') return [];
      return (JSON.parse(reading.prices_json) as OfficialPrice[]).flatMap(({ modelId, note, ...price }) => {
        const known = entries.filter((entry) => entry.provider === reading.provider
          && (entry.modelId === modelId || entry.modelId.replace(/-\d{8}$/, '') === modelId));
        // A release the catalog has not met yet is still worth a price; an old model nobody here uses is not.
        const ids = known.length ? known.map((entry) => entry.modelId) : isCurrentGeneration(modelId) ? [modelId] : [];
        return ids.flatMap((id): ModelPriceProposal[] => {
          const current = known.find((entry) => entry.modelId === id)?.pricing
            .find((row) => row.appliesTo?.servingProvider === reading.provider && row.appliesTo.accountKind === 'api');
          if (current && current.provenance.observedAt > reading.read_at) return [];
          const same = !!current && PRICE_KEYS.every((key) => current[key] === price[key]);
          if (same && (current.freshness === 'live' || current.freshness === 'fresh')) return [];
          const body = {
            modelKey: modelKey(reading.provider, id), modelId: id, provider: reading.provider,
            reason: !current ? 'new' as const : same ? 'expiring' as const : 'changed' as const,
            price: { ...price, currency: 'USD' as const },
            ...(current ? { current: { ...Object.fromEntries(PRICE_KEYS.map((key) => [key, current[key]])) as Partial<typeof price>,
              pricingVersion: current.pricingVersion } } : {}),
            ...(note ? { note } : {}),
          };
          return [{ ...body, sourceUrl: reading.source_url, readAt: reading.read_at,
            digest: createHash('sha256').update(JSON.stringify(body)).digest('hex') }];
        });
      });
    }).sort((a, b) => a.modelKey.localeCompare(b.modelKey));
  }

  /**
   * Enter the prices a person approved, all or none. Each digest covers the model, the new price and the one it
   * replaces, so an approval never enters numbers other than those shown. Returns undefined when one no longer stands.
   */
  approvePrices(digests: string[]): ModelPriceProposal[] | undefined {
    return this.db.transaction(() => {
      const open = new Map(this.priceProposals().map((proposal) => [proposal.digest, proposal]));
      const approved = [...new Set(digests)].map((digest) => open.get(digest));
      if (!approved.every((proposal) => proposal !== undefined)) return undefined;
      for (const { provider, modelId, price, note, sourceUrl, readAt } of approved) {
        const provenance: Provenance = {
          // `manual` keeps its 30/60-day life. The observation is when the page was read, not when it was approved.
          source: 'manual', tier: 'manual', observedAt: readAt, normalizationVersion: CATALOG_NORMALIZATION_VERSION,
          attribution: `read from ${sourceUrl}${note ? ` (${note})` : ''} and approved by a person on ${nowIso(this.now).slice(0, 10)}`,
        };
        this.insertPrice(provider, modelId, { ...price, appliesTo: { servingProvider: provider, accountKind: 'api' }, pricingVersion: readAt, provenance });
        // Identity only where there is none: the seed's own row carries the aliases.
        const observation: CatalogObservation = { modelId, provider, provenance };
        this.db.prepare(`INSERT INTO model_catalog (provider, model_id, source, tier, observed_at, catalog_revision, entry_json)
                         VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(provider, model_id, source) DO NOTHING`)
          .run(provider, modelId, provenance.source, provenance.tier, readAt, CATALOG_REVISION, JSON.stringify(observation));
      }
      return approved;
    })();
  }

  // --- sources ------------------------------------------------------------

  /**
   * Cold start: a workspace that has synced provider discovery but never pressed
   * Refresh still has a catalog. Local only, once per process — routing never
   * depends on this, and no external source is contacted.
   */
  private hydrateOnce(): void {
    if (this.hydrated) return;
    this.hydrated = true;
    const { n } = this.db.prepare('SELECT COUNT(*) n FROM model_catalog').get() as { n: number };
    if (n === 0) this.refreshLocalEvidence();
  }

  /** Provider discovery is the authority for which assistant can serve what. */
  private discoveryObservations(): CatalogObservation[] {
    const observedAt = nowIso(this.now);
    const out: CatalogObservation[] = [];
    for (const assistant of this.registry.list()) {
      const manifest = assistant.manifestParsed;
      if (!manifest) continue;
      const source = manifest.evidence.source;
      for (const model of manifest.core.models) {
        out.push({
          modelId: model.id,
          provider: assistant.provider,
          displayName: model.displayName,
          status: assistant.enabled === 1 ? 'available' : 'unknown',
          provenance: {
            source, tier: tierFor(source),
            observedAt: manifest.evidence.observedAt || observedAt,
            normalizationVersion: CATALOG_NORMALIZATION_VERSION,
            attribution: `capability discovery for ${assistant.id}`,
          },
        });
      }
    }
    return out;
  }

  /**
   * Models this workspace has actually been served, from persisted run
   * evidence. `runtime-probe` because it is our own measurement — and it only
   * ever contains ids a provider reported. Grouped by serving provider so an
   * observation merges onto the provider that actually served it.
   */
  private observedRunObservations(): CatalogObservation[] {
    const rows = this.db
      .prepare(`SELECT r.model_resolved model_id, a.provider provider, MAX(r.started_at) observed_at
                  FROM runs r JOIN assistants a ON a.id = r.assistant_id
                 WHERE r.model_resolved IS NOT NULL
                 GROUP BY r.model_resolved, a.provider`)
      .all() as Array<{ model_id: string; provider: string; observed_at: string }>;
    return rows.map((row) => ({
      modelId: row.model_id,
      provider: row.provider,
      status: 'available' as const,
      provenance: {
        source: 'runtime-probe' as const, tier: 'measured-own' as const,
        observedAt: row.observed_at, normalizationVersion: CATALOG_NORMALIZATION_VERSION,
        attribution: 'provider-reported model identity on this workspace’s own runs',
      },
    }));
  }

  private priceSeedObservations(): CatalogObservation[] {
    // Oldest first, so a model a later revision re-prices stores that
    // revision's identity row last; each revision's price row stays.
    return PRICE_SEED_REVISIONS.flatMap((revision) => revision.entries.map((seed) => {
      const provenance: Provenance = {
        // Pinned, never `now`: refreshing a snapshot does not re-observe it.
        source: 'manual', tier: 'manual', observedAt: revision.observedAt,
        normalizationVersion: CATALOG_NORMALIZATION_VERSION,
        attribution: `manually transcribed from ${revision.source} on ${revision.version}`,
      };
      return {
        modelId: seed.modelId, provider: seed.provider, aliases: seed.aliases,
        provenance, pricing: [{ ...seed.price, pricingVersion: revision.version, provenance }],
      };
    }));
  }


  // --- persistence ---------------------------------------------------------

  private store(observations: CatalogObservation[]): void {
    this.db.transaction(() => {
      for (const observation of observations) {
        this.db
          .prepare(`INSERT INTO model_catalog (provider, model_id, source, tier, observed_at, catalog_revision, entry_json)
                    VALUES (?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(provider, model_id, source) DO UPDATE SET
                      tier = excluded.tier, observed_at = excluded.observed_at,
                      catalog_revision = excluded.catalog_revision, entry_json = excluded.entry_json`)
          .run(observation.provider, observation.modelId, observation.provenance.source, observation.provenance.tier,
            observation.provenance.observedAt, CATALOG_REVISION, JSON.stringify(observation));
        for (const price of observation.pricing ?? []) this.insertPrice(observation.provider, observation.modelId, price);
      }
    })();
  }

  private insertPrice(provider: string, modelId: string, price: ModelPriceEvidence): void {
    this.db
      .prepare(`INSERT INTO model_prices (provider, model_id, pricing_version, serving_provider, account_kind, source, tier, observed_at, price_json)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(provider, model_id, pricing_version, serving_provider, account_kind) DO UPDATE SET
                  source = excluded.source, tier = excluded.tier, observed_at = excluded.observed_at, price_json = excluded.price_json`)
      .run(provider, modelId, price.pricingVersion, price.appliesTo?.servingProvider ?? '*',
        price.appliesTo?.accountKind ?? '*', price.provenance.source, price.provenance.tier,
        price.provenance.observedAt, JSON.stringify(price));
  }

  private storeReading(reading: PriceReading): void {
    this.db.prepare(`INSERT INTO model_price_readings (provider, source_url, read_at, prices_json) VALUES (?, ?, ?, ?)
                     ON CONFLICT(provider) DO UPDATE SET source_url = excluded.source_url, read_at = excluded.read_at, prices_json = excluded.prices_json`)
      .run(reading.provider, reading.sourceUrl, reading.readAt, JSON.stringify(reading.prices));
  }

  private recordAttempt(source: string, status: string, entries: number, detail: string | undefined, startedAt: string): void {
    this.db
      .prepare('INSERT INTO model_catalog_refresh (source, status, detail, entries, started_at, finished_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(source, status, detail ?? null, entries, startedAt, nowIso(this.now));
  }

  /** Keyed by `provider:modelId`: a price binds to the provider's model, not to a bare id. */
  private pricesByModel(): Map<string, ModelPriceView[]> {
    const nowMs = this.now().getTime();
    const rows = this.db
      .prepare('SELECT provider, model_id, tier, observed_at, price_json FROM model_prices ORDER BY pricing_version DESC')
      .all() as Array<{ provider: string; model_id: string; tier: Provenance['tier']; observed_at: string; price_json: string }>;
    const out = new Map<string, ModelPriceView[]>();
    for (const row of rows) {
      const key = modelKey(row.provider, row.model_id);
      const list = out.get(key) ?? [];
      const evidence = JSON.parse(row.price_json) as ModelPriceEvidence;
      // Freshness is read-time, from the evidence's own observation time.
      list.push({ ...evidence, freshness: freshnessOf(evidence.provenance.observedAt, evidence.provenance.tier, nowMs) });
      out.set(key, list);
    }
    return out;
  }

  /** JOIN, not a second availability system: discovery decides, M12 renders. */
  private availabilityFromDiscovery(): Map<string, AssistantId[]> {
    const out = new Map<string, AssistantId[]>();
    for (const assistant of this.registry.list()) {
      const manifest: CapabilityManifest | null = assistant.manifestParsed;
      if (!manifest || assistant.enabled !== 1) continue;
      for (const model of manifest.core.models) {
        // Keyed by the serving provider's identity: Codex's `default` is not
        // Cursor's, so availability never crosses providers.
        const key = modelKey(assistant.provider, model.id);
        const list = out.get(key) ?? [];
        list.push(assistant.id as AssistantId);
        out.set(key, list);
      }
    }
    return out;
  }
}
