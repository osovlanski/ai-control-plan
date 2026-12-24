import { CatalogSourceError } from './artificial-analysis.js';
import type { CatalogSource, OfficialPrice } from './model-catalog.js';

/** The page a person would read, and the Markdown form of it that this module reads. */
export const ANTHROPIC_PRICING_URL = 'https://platform.claude.com/docs/en/about-claude/pricing';
const MARKDOWN_URL = `${ANTHROPIC_PRICING_URL}.md`;
const MAX_PAGE_CHARS = 1_000_000;
const TIMEOUT_MS = 15_000;

const HEADER = ['Model', 'Base input tokens', '5m cache writes', '1h cache writes', 'Cache hits and refreshes', 'Output tokens'];
const NAME = /^Claude ([A-Z][a-z]+) (\d+)(?:\.(\d+))?(?: \((.*)\))?$/;
const PRICE = /^\$(\d+(?:\.\d+)?) \/ MTok(?:<sup>\d+<\/sup>)?$/;
const TIER = /^for prompts (up to|over) ([\d,]+) tokens$/;

const cells = (line: string): string[] => line.trim().replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim());

/**
 * The "Model pricing" table of the page, as list prices on the provider's own API.
 *
 * A row is used only when all of it is understood. A changed header, or a table with no usable row, throws, so a
 * redesigned page proposes nothing. Retired and limited-access models are left out: an ordinary API account cannot
 * be billed for them. A model priced by prompt length needs both of its rows, and gets the higher price of each kind:
 * a price record has no tier, and an upper bound never undercounts.
 */
export function parseAnthropicPrices(markdown: string): { prices: OfficialPrice[]; unread: number } {
  const lines = markdown.split(/\r?\n/);
  const heading = lines.findIndex((line) => line.trim() === '## Model pricing');
  const start = heading < 0 ? -1 : lines.findIndex((line, i) => i > heading && line.startsWith('|'));
  if (start < 0 || lines.slice(heading + 1, start).some((line) => line.startsWith('#'))
    || cells(lines[start]!).join('|') !== HEADER.join('|')) throw new CatalogSourceError('malformed response');

  const read = new Map<string, Array<OfficialPrice & { tier?: string }>>();
  const unread = new Set<string>();
  for (const line of lines.slice(start + 2)) {
    if (!line.startsWith('|')) break;
    const [name = '', ...values] = cells(line);
    const model = NAME.exec(name);
    const note = model?.[4];
    if (note && /^\[(limited availability|retired\b)/.test(note)) continue;
    const modelId = model ? ['claude', model[1]!.toLowerCase(), model[2], model[3]].filter(Boolean).join('-') : name;
    const tier = note ? TIER.exec(note) : undefined;
    const usd = values.map((value) => Number(PRICE.exec(value)?.[1] ?? NaN));
    if (!model || (note && !tier) || usd.length !== 5 || !usd.every((value) => value > 0)) { unread.add(modelId); continue; }
    const [inputPerMtok, cacheWritePerMtok, , cacheReadPerMtok, outputPerMtok] = usd as [number, number, number, number, number];
    read.set(modelId, [...(read.get(modelId) ?? []), {
      modelId, inputPerMtok, outputPerMtok, cacheReadPerMtok, cacheWritePerMtok, ...(tier ? { tier: `${tier[1]} ${tier[2]}` } : {}),
    }]);
  }

  const prices: OfficialPrice[] = [];
  for (const [modelId, rows] of read) {
    if (unread.has(modelId)) continue;
    const [first, second] = rows as [OfficialPrice & { tier?: string }, (OfficialPrice & { tier?: string })?];
    if (rows.length === 1 && !first.tier) { prices.push(first); continue; }
    // Two tiers that meet at one length, and nothing else, cover every prompt.
    const limit = first.tier?.split(' ').at(-1);
    if (rows.length !== 2 || [first.tier, second!.tier].sort().join() !== `over ${limit},up to ${limit}`) { unread.add(modelId); continue; }
    const higher = (key: 'inputPerMtok' | 'outputPerMtok' | 'cacheReadPerMtok' | 'cacheWritePerMtok') => Math.max(first[key], second![key]);
    prices.push({
      modelId, inputPerMtok: higher('inputPerMtok'), outputPerMtok: higher('outputPerMtok'),
      cacheReadPerMtok: higher('cacheReadPerMtok'), cacheWritePerMtok: higher('cacheWritePerMtok'),
      note: `the higher of two prices, split at ${limit} prompt tokens`,
    });
  }
  if (!prices.length) throw new CatalogSourceError('malformed response');
  return { prices, unread: unread.size };
}

/**
 * Reads the provider's price list. It sends no key and no content, and what it returns is a reading: a price enters
 * the catalog only when a person approves it (`ModelCatalogService.approvePrices`).
 */
export function createAnthropicPriceSource(now: () => Date = () => new Date()): CatalogSource {
  return {
    name: 'anthropic-prices',
    async collect({ fetch }) {
      let page: string;
      try {
        const response = await fetch(MARKDOWN_URL, { headers: { accept: 'text/markdown' }, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
        if (!response.ok) throw new CatalogSourceError(response.status === 429 ? 'rate limited' : 'unavailable');
        page = await response.text();
      } catch (err) {
        throw err instanceof CatalogSourceError ? err : new CatalogSourceError('unavailable');
      }
      if (page.length > MAX_PAGE_CHARS) throw new CatalogSourceError('malformed response');
      const { prices, unread } = parseAnthropicPrices(page);
      return {
        observations: [],
        prices: { provider: 'anthropic', sourceUrl: ANTHROPIC_PRICING_URL, readAt: now().toISOString(), prices },
        detail: `${prices.length} prices read${unread ? `; ${unread} models not understood` : ''}`,
      };
    },
  };
}
