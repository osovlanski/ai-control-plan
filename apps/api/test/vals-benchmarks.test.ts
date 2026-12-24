import { describe, expect, it } from 'vitest';
import { qualityBenchmark, type BenchmarkPrior } from '@agent-plane/core';
import type { CatalogObservation } from '../src/modules/model-catalog.js';
import { isEffortTagged, priorEffort } from '../src/modules/model-selection.js';
import { createValsSource } from '../src/modules/vals-benchmarks.js';

const never = (() => { throw new Error('the scores are copied by hand; nothing is fetched'); }) as unknown as typeof fetch;
const rows = async () => await createValsSource().collect({ fetch: never }) as CatalogObservation[];
const at = async (modelId: string, effort: string): Promise<BenchmarkPrior[]> =>
  (await rows()).find((row) => row.modelId === modelId)!.benchmarks!.filter((prior) => priorEffort(prior) === effort);

describe('Terminal-Bench 4.1 by Vals AI', () => {
  it('names the source, licence, date and effort of every score, and makes no request', async () => {
    const all = (await rows()).flatMap((row) => row.benchmarks!);
    expect(all).toHaveLength(8);
    for (const prior of all) {
      expect(isEffortTagged(prior)).toBe(true);
      expect(prior).toMatchObject({ dimension: 'coding', raw: { metric: 'terminal_bench_4_1' }, normalized: prior.raw.value / 100,
        provenance: { source: 'external:vals-ai', tier: 'external-benchmark', observedAt: '2026-12-24T00:00:00.000Z' } });
      expect(prior.provenance.attribution).toContain('CC BY 4.0');
    }
  });

  it('never makes a model available or known: the rows carry scores only', async () => {
    for (const row of await rows()) expect(row).not.toHaveProperty('establishes');
  });

  it('scores code work once every candidate ran at a scored effort, and leaves the rest to the general index', async () => {
    const general = (value: number) => ({ dimension: 'general' as const, freshness: 'fresh' as const, raw: { metric: 'intelligence', value, unit: 'x' } });
    const [opus, sonnet, haiku] = await Promise.all([at('claude-opus-5-6', 'high'), at('claude-sonnet-5-6', 'high'), at('claude-haiku-5-5', 'high')]);
    expect(haiku).toEqual([]); // Vals ran it at max only
    expect(qualityBenchmark('coding', [[...opus!, general(1)], [...sonnet!, general(1)]])).toBe('terminal_bench_4_1');
    expect(qualityBenchmark('review', [[...opus!, general(1)], [...sonnet!, general(1)]])).toBe('intelligence');
    expect(qualityBenchmark('coding', [[...opus!, general(1)], [...sonnet!, general(1)], [general(1)]])).toBe('intelligence');
  });
});
