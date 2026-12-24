/**
 * API 2.51: the provider's price page is read by a refresh, and a price enters the catalog only by approval.
 * The fixture is the "Model pricing" table as served on 2026-12-24.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ModelPriceProposal } from '@agent-plane/core';
import { credentialPath, readCredential } from '../src/auth/credential-file.js';
import { loadConfig, type ResolvedConfig } from '../src/config.js';
import { openDb, type Db } from '../src/db/index.js';
import { ANTHROPIC_PRICING_URL, createAnthropicPriceSource, parseAnthropicPrices } from '../src/modules/anthropic-prices.js';
import { modelPrice } from '../src/modules/model-selection.js';
import { buildServer, type BuiltServer } from '../src/server.js';

const PAGE = readFileSync(new URL('./fixtures/anthropic-pricing.md', import.meta.url), 'utf8');
const priceOf = (page: string, modelId: string) => parseAnthropicPrices(page).prices.find((price) => price.modelId === modelId);

describe('reading the page', () => {
  it('reads every model an API account can use, and leaves out retired and limited-access ones', () => {
    const { prices, unread } = parseAnthropicPrices(PAGE);
    expect(unread).toBe(0);
    expect(prices.map((price) => price.modelId)).toEqual([
      'claude-fable-5-2', 'claude-fable-5-1', 'claude-fable-5', 'claude-opus-5-6', 'claude-opus-5-5', 'claude-opus-5', 'claude-opus-4-8',
      'claude-opus-4-7', 'claude-opus-4-6', 'claude-opus-4-5', 'claude-sonnet-5-6', 'claude-sonnet-5-5', 'claude-sonnet-5', 'claude-sonnet-4-6',
      'claude-haiku-5-5', 'claude-haiku-4-5',
    ]);
    expect(priceOf(PAGE, 'claude-opus-5-6')).toEqual({ modelId: 'claude-opus-5-6', inputPerMtok: 4, outputPerMtok: 20, cacheReadPerMtok: 0.2, cacheWritePerMtok: 5 });
  });

  it('takes the higher price of a model priced by prompt length, and only when both of its rows are there', () => {
    expect(priceOf(PAGE, 'claude-haiku-5-5')).toEqual({
      modelId: 'claude-haiku-5-5', inputPerMtok: 0.5, outputPerMtok: 2.5, cacheReadPerMtok: 0.05, cacheWritePerMtok: 0.625,
      note: 'the higher of two prices, split at 100,000 prompt tokens',
    });
    const oneTier = PAGE.split('\n').filter((line) => !line.includes('over 100,000')).join('\n');
    expect(priceOf(oneTier, 'claude-haiku-5-5')).toBeUndefined();
    expect(parseAnthropicPrices(oneTier).unread).toBe(1);
  });

  it.each([
    ['another unit', '| Claude Opus 5.6 | $4 / MTok', '| Claude Opus 5.6 | $4 / KTok'],
    ['a note it does not know', '| Claude Opus 5.6 |', '| Claude Opus 5.6 (batch only) |'],
    ['a zero price', '| Claude Opus 5.6 | $4 / MTok', '| Claude Opus 5.6 | $0 / MTok'],
    ['a second row', '| Claude Opus 5.6 |', '| Claude Opus 5.6 | $1 / MTok | $1 / MTok | $1 / MTok | $1 / MTok | $1 / MTok |\n| Claude Opus 5.6 |'],
  ])('leaves out a model whose row has %s, and says so', (_name, from, to) => {
    const page = PAGE.replace(from, to);
    expect(page).not.toBe(PAGE);
    expect(priceOf(page, 'claude-opus-5-6')).toBeUndefined();
    expect(parseAnthropicPrices(page)).toMatchObject({ unread: 1 });
    expect(priceOf(page, 'claude-sonnet-5-6')).toBeDefined();
  });

  it.each([
    ['columns in another order', PAGE.replace('| 5m cache writes | 1h cache writes |', '| 1h cache writes | 5m cache writes |')],
    ['no such section', PAGE.replace('## Model pricing', '## Prices')],
    ['a section with no table', '## Model pricing\n\nSee below.\n\n## Batch\n\n| Model |\n| --- |\n'],
    ['a sign-in page', '<html>Sign in</html>'],
  ])('refuses a page with %s', (_name, page) => {
    expect(() => parseAnthropicPrices(page)).toThrow('malformed response');
  });
});

let home: string | undefined; let db: Db; let config: ResolvedConfig; let built: BuiltServer | undefined;
let clock: Date; let page: string; let answer: () => Response; let asked: Array<[string, RequestInit | undefined]>;
const now = () => clock;
async function boot() {
  clock = new Date('2026-12-24T07:00:00Z'); page = PAGE; asked = [];
  answer = () => new Response(page, { headers: { 'content-type': 'text/markdown' } });
  home = mkdtempSync(join(tmpdir(), 'price-proposals-'));
  config = loadConfig({ AGENT_PLANE_HOME: home });
  config.assistants = { 'claude-api': { provider: 'anthropic', accountKind: 'api' } };
  db = openDb(config.dbPath);
  built = buildServer({
    config, db, now, modelCatalogSources: [createAnthropicPriceSource(now)],
    modelCatalogFetch: (async (url: string, init?: RequestInit) => { asked.push([url, init]); return answer(); }) as typeof fetch,
  });
}
afterEach(async () => {
  if (built) { await built.orchestrator.shutdown(); await built.app.close(); db.close(); }
  if (home) rmSync(home, { recursive: true, force: true });
  built = undefined; home = undefined;
});
const call = async (method: 'GET' | 'POST', url: string, payload?: object) => {
  const token = readCredential(credentialPath(config.dir)).secrets.at(-1)!.secret;
  const response = await built!.app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, ...(payload ? { payload } : {}) });
  return { status: response.statusCode, body: response.json() };
};
const refresh = async () => (await call('POST', '/api/models/refresh')).body.attempts.find((a: { source: string }) => a.source === 'anthropic-prices');
const proposals = async (): Promise<ModelPriceProposal[]> => (await call('GET', '/api/models')).body.priceProposals;
const approve = (...digests: string[]) => call('POST', '/api/models/prices/approve', { proposals: digests });
const inForce = (modelId: string) => modelPrice({ db, config, catalog: built!.modelCatalog, now }, 'claude-api', 'anthropic', modelId);
const reprice = (from: string, to: string) => { page = page.replace(from, to); expect(page).toContain(to); };
const SONNET = '| Claude Sonnet 5.6 | $2 / MTok | $2.50 / MTok | $4 / MTok | $0.10 / MTok<sup>2</sup> | $10 / MTok |';
const DEARER = '| Claude Sonnet 5.6 | $3 / MTok | $3.75 / MTok | $6 / MTok | $0.15 / MTok | $15 / MTok |';

describe('proposals', () => {
  it('asks for the page with nothing about this workspace, and proposes only what the catalog lacks', async () => {
    await boot();
    expect(await proposals()).toEqual([]);
    expect(await refresh()).toEqual({ source: 'anthropic-prices', status: 'ok', entries: 16, detail: '16 prices read' });
    expect(asked).toHaveLength(1);
    expect(asked[0]![0]).toBe(`${ANTHROPIC_PRICING_URL}.md`);
    expect(asked[0]![1]).toMatchObject({ headers: { accept: 'text/markdown' }, redirect: 'error' });
    expect(Object.keys(asked[0]![1]!).sort()).toEqual(['headers', 'redirect', 'signal']);
    // Every seeded price still matches the page. Fable 5 has none here; the Claude 4 models nobody here uses are left out.
    expect((await proposals()).map((p) => [p.modelId, p.reason])).toEqual([['claude-fable-5', 'new']]);
  });

  it('changes no price by reading: a changed price is used only once approved, also when it went up', async () => {
    await boot();
    reprice(SONNET, DEARER);
    await refresh();
    const changed = (await proposals()).find((p) => p.modelId === 'claude-sonnet-5-6')!;
    expect(changed).toMatchObject({
      reason: 'changed', sourceUrl: ANTHROPIC_PRICING_URL, readAt: '2026-12-24T07:00:00.000Z',
      price: { inputPerMtok: 3, outputPerMtok: 15, cacheReadPerMtok: 0.15, cacheWritePerMtok: 3.75, currency: 'USD' },
      current: { inputPerMtok: 2, outputPerMtok: 10, pricingVersion: '2026-12-23' },
    });
    expect(inForce('claude-sonnet-5-6')).toEqual({ pricingVersion: '2026-12-23', inputPerMtok: 2, outputPerMtok: 10 });

    const { status, body } = await approve(changed.digest);
    expect(status).toBe(200);
    expect(body.approved).toEqual([changed]);
    expect(body.priceProposals.map((p: ModelPriceProposal) => p.modelId)).toEqual(['claude-fable-5']);
    const dearer = { pricingVersion: '2026-12-24T07:00:00.000Z', inputPerMtok: 3, outputPerMtok: 15 };
    expect(inForce('claude-sonnet-5-6')).toEqual(dearer);

    // The next refresh re-reads the seed. It takes back neither the price nor the alias, and history stays.
    await refresh();
    expect(inForce('claude-sonnet-5-6')).toEqual(dearer);
    const entry = built!.modelCatalog.resolve('sonnet').entry!;
    expect(entry.pricing.map((p) => p.pricingVersion)).toEqual(['2026-12-24T07:00:00.000Z', '2026-12-23']);
    expect(entry.pricing[0]!.provenance).toMatchObject({ tier: 'manual', attribution: `read from ${ANTHROPIC_PRICING_URL} and approved by a person on 2026-12-24` });
  });

  it('gives a new release a catalog entry with the approved price', async () => {
    await boot();
    reprice(SONNET, `| Claude Sonnet 6 | $1 / MTok | $1.25 / MTok | $2 / MTok | $0.05 / MTok | $5 / MTok |\n${SONNET}`);
    await refresh();
    expect(built!.modelCatalog.resolve('claude-sonnet-6').entry).toBeUndefined();
    const found = (await proposals()).find((p) => p.modelId === 'claude-sonnet-6')!;
    expect(found).toMatchObject({ reason: 'new' });
    expect(found.current).toBeUndefined();
    await approve(found.digest);
    expect(built!.modelCatalog.resolve('claude-sonnet-6').entry).toMatchObject({ availableVia: [], pricing: [{ inputPerMtok: 1 }] });
  });

  it('proposes an unchanged price again once its record is no longer fresh, so it does not run out', async () => {
    await boot();
    clock = new Date('2027-01-25T07:00:00Z');
    await refresh();
    const haiku = (await proposals()).filter((p) => p.modelId.startsWith('claude-haiku'));
    expect(haiku.map((p) => [p.modelId, p.reason])).toEqual([
      ['claude-haiku-4-5', 'expiring'], ['claude-haiku-4-5-20251001', 'expiring'], ['claude-haiku-5-5', 'expiring'],
    ]);
    expect((await approve(...haiku.map((p) => p.digest))).status).toBe(200);
    clock = new Date('2027-03-01T07:00:00Z'); // the seed ended on 2027-02-21
    expect(inForce('claude-haiku-5-5')).toMatchObject({ inputPerMtok: 0.5 });
    expect(inForce('claude-opus-5-6')).toBeUndefined();
  });

  it('refuses all of an approval when one price is no longer the one shown', async () => {
    await boot();
    reprice(SONNET, DEARER);
    await refresh();
    const shown = await proposals();
    expect(shown).toHaveLength(2);
    reprice(DEARER, DEARER.replace('$15 /', '$16 /'));
    await refresh();
    const refused = await approve(...shown.map((p) => p.digest));
    expect(refused.status).toBe(409);
    expect(refused.body.priceProposals.find((p: ModelPriceProposal) => p.modelId === 'claude-sonnet-5-6').price.outputPerMtok).toBe(16);
    expect(inForce('claude-sonnet-5-6')).toMatchObject({ outputPerMtok: 10 });
    expect(inForce('claude-fable-5')).toBeUndefined();
    // Reading the same numbers again leaves an approval standing.
    clock = new Date('2026-12-25T07:00:00Z');
    const again = await proposals();
    await refresh();
    expect((await approve(...again.map((p) => p.digest))).status).toBe(200);
  });

  it.each([{}, { proposals: [] }, { proposals: [1] }, { proposals: 'all' }])('refuses %j', async (body) => {
    await boot();
    expect((await call('POST', '/api/models/prices/approve', body)).status).toBe(400);
  });

  it('keeps the last good reading through a failed one, for a week', async () => {
    await boot();
    await refresh();
    answer = () => { throw new Error('connect ECONNREFUSED secret-host'); };
    expect(await refresh()).toMatchObject({ status: 'failed', detail: 'anthropic-prices: unavailable' });
    page = '<html>'; answer = () => new Response(page);
    expect(await refresh()).toMatchObject({ status: 'failed', detail: 'anthropic-prices: malformed response' });
    expect(await proposals()).toHaveLength(1);
    clock = new Date('2027-01-01T08:00:00Z');
    expect(await proposals()).toEqual([]);
  });
});
