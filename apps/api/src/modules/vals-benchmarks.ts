import { normalizeBenchmark } from '@agent-plane/core';
import type { CatalogSource } from './model-catalog.js';

const VALS_NORMALIZATION_VERSION = 'vals-normalization-v1';
const LEADERBOARD = 'https://www.vals.ai/benchmarks/terminal-bench-4-1';
/** When a person read the page. Pinned: loading the rows again does not observe them again, so they expire. */
const READ_AT = '2026-12-24T00:00:00.000Z';

/**
 * Terminal-Bench 4.1 as run by Vals AI: the percentage of 66 long terminal tasks solved, mean of three runs, in one
 * agent harness (mini-SWE-agent) for every model. A quarter of the tasks are software; the rest are science, ML,
 * operations and others. The standard error is 2 to 5 points, so Opus 5.6 and Sonnet 5.6 at high are not clearly apart.
 *
 * `effort` is the level Vals ran, which differs by model: each model page names it, and the post
 * vals.ai/research/claude-opus-sonnet-5-6-evaluation gives the 5.6 models at max. A row counts only for a model whose
 * own runs report the same effort.
 */
const TERMINAL_BENCH_4_1: ReadonlyArray<readonly [modelId: string, effort: 'high' | 'max', percent: number]> = [
  ['claude-opus-5-6', 'high', 67.17],
  ['claude-opus-5-6', 'max', 68.7],
  ['claude-fable-5-2', 'high', 66.16],
  ['claude-sonnet-5-6', 'high', 62.63],
  ['claude-sonnet-5-6', 'max', 68.7],
  ['claude-sonnet-5-5', 'max', 63.64],
  ['claude-opus-5-5', 'max', 62.12],
  ['claude-haiku-5-5', 'max', 35.86],
];

/** Scores copied by hand, like the seeded prices. It makes no request. */
export function createValsSource(): CatalogSource {
  return {
    name: 'vals-terminal-bench',
    async collect() {
      return [...new Set(TERMINAL_BENCH_4_1.map(([modelId]) => modelId))].map((modelId) => {
        const provenance = {
          source: 'external:vals-ai' as const, tier: 'external-benchmark' as const, observedAt: READ_AT,
          normalizationVersion: VALS_NORMALIZATION_VERSION,
          attribution: `Vals AI, Terminal-Bench 4.1 (${LEADERBOARD}), CC BY 4.0`,
        };
        return {
          modelId, provider: 'anthropic', provenance,
          benchmarks: TERMINAL_BENCH_4_1.filter(([id]) => id === modelId).map(([, effort, percent]) => ({
            dimension: 'coding' as const,
            normalized: normalizeBenchmark({ value: percent, direction: 'higher', scaleMax: 100 })!,
            raw: { metric: 'terminal_bench_4_1', value: percent, unit: 'percent-of-tasks' },
            sourceModelId: `anthropic/${modelId}`,
            normalizationVersion: VALS_NORMALIZATION_VERSION,
            provenance: { ...provenance, benchmark: {
              release: 'terminal-bench-4.1', category: 'coding', publishedAt: '2026-12-22', configuration: `harness=mini-swe-agent; effort=${effort}`,
            } },
            freshness: 'fresh' as const, // replaced at read time
          })),
        };
      });
    },
  };
}
