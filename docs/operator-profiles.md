# Optimization profiles in Operator shadow comparisons

Use `profilePolicy(name, baseline)` to prepare an [offline vector comparison](operator-vector-choice.md). An optimization profile is separate from the routing profile and the requested reasoning effort. These are provisional preferences for simulation. They grant no model access and change no live execution.

| Profile | Quality | Availability | Reliability | Cost | Latency |
| --- | ---: | ---: | ---: | ---: | ---: |
| economy | 2 | 1 | 1 | 8 | 1 |
| balanced | 4 | 2 | 2 | 1 | 1 |
| quality | 8 | 1 | 3 | 1 | 1 |
| fast | 2 | 2 | 1 | 1 | 8 |
| background | 3 | 1 | 3 | 4 | 0 |
| critical | 4 | 3 | 4 | 1 | 1 |

Weights replace the baseline's soft weights. The scorer normalizes by their sum. A baseline cost weight of zero keeps the price term disabled, allowing comparisons with unknown spend. Economy then uses only its remaining terms. Explicit lower-cost routing preference still takes precedence under the existing joint comparator.

Every profile retains the suite's minimum sample size, hard p95 deadline if supplied, price scale and coverage floors. Background assigns zero latency weight even when a hard deadline still applies. Critical additionally requires perfect measured quality, availability and worst-window reliability. A limited sample can never guarantee future perfection. The original eligibility, safety and approval checks still apply.

## Compare a decomposed prompt

Run the synthetic shadow planner from the repository root.

```sh
pnpm --filter @agent-plane/api exec node --import tsx test/optimized-plan.demo.ts
pnpm --filter @agent-plane/api exec vitest run test/operator-profiles.test.ts test/optimized-plan.test.ts
```

Pass a shared joint replay context, phase-specific evidence and history to `previewOptimizedPlan`. Supply one independently approved batch per slot (single, code, tests, review) with its own suite, proposals, trials, scoped vectors and hard policy floors. Use only trusted, current snapshots. The planner cannot establish their provenance. Keep mandatory functional checks in the safety gate when partial credit is allowed.

By default the parent and implementation use balanced, tests use background, and review uses quality. Set `optimize` to select one profile for the whole comparison or `childProfiles` to override individual phases. A critical parent forces critical children. These presets leave the routing profile, constraints, model pins, lane and remaining budget intact.

The preview reports each comparison and effort independently. A null effort means provider default. The existing planner still requires known write sets and comparable history before recommending a split. In the demonstration two different providers win individual phases but sparse history keeps a single task. These comparisons are hypothetical and do not reserve aggregate spend, grant approval, start tasks or change the live CLI.
