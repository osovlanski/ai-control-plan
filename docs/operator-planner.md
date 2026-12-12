# Operator V2 planner preview

[Step 4](intelligent-operator-v2.md) is an offline comparison. Run the synthetic examples from the repository root.

```sh
pnpm --filter @agent-plane/api exec node --import tsx src/bin/operator-planner.ts
```

A typo stays single. The parser checklist estimates $2 for one run versus $1 for the split ($0.50 + $0.25 + $0.25 in handoffs). The two children request different models and efforts. Each has a verification step. The dependent path takes 12 synthetic seconds, including one second of command checks.

## Inputs and trust

[previewPlan](../apps/api/src/modules/operator-planner.ts) accepts a one-line goal, optionally followed by an explicit checklist. It never invents subtasks from prose.

```text
Fix the parser and cover the regression.
Checklist:
- code | Fix empty input handling | src/parser.ts | - | Typecheck the parser
- tests | Add empty input case | test/parser.ts | code | Run parser tests
```

Each line names a unique ID, goal, one literal repository-relative write, comma-separated sibling dependencies (or `-`) and verification text. The parser rejects malformed or nested rows, unknown dependencies, cycles, conflicting writes (including case and prefix collisions) and excess children. The default cap is 20. Supply the workspace limit from 1 to 100. Paths are lexical only. The preview never inspects symlinks or executes checks.

The caller supplies a trusted shadow replay for the summary under `single` and for each goal under its ID. The [example](../apps/api/src/modules/operator-planner-example.ts) injects synthetic choices. The planner checks the V1 kind, validates the complete observation batch for the workspace and lane, and rechecks exact target and effort evidence at the supplied time. The caller owns policy, approval, quota, alias resolution and binding each replay to its original intent. History must already be scoped to this workspace and lane. No current scheduler or approval state is simulated. The neutral wait fields in run estimates cannot establish readiness.

## Decision rule

- Without an eligible baseline return `none`. With fewer than two children or an unavailable child keep `single` and omit the split total.
- Compare a conservative one-run baseline from `estimateRun` with `estimateParent` over the proposed children. The [existing estimators](contracts/run-estimate-v1.md) count observed handoff, retry and verification overhead for the split. Operator-authored planning stays inapplicable. Handoffs are estimated from historical extra runs per task, independent of dependency edge count. Effort is requested only and is absent from cohort keys.
- Require high confidence throughout, complete run prices and no missing handoff or retry measurements. All providers must agree with the account billing kind and share one metric. Metered accounts compare API spend. Subscription accounts compare API equivalents only, which cannot establish actual spend or quota savings.
- Recommend `split` only when its sum of upper quartiles is below the baseline lower quartile. Otherwise keep `single`. This is a conservative heuristic, with no implied statistical guarantee. Duration and token estimates are advisory.

The function creates no tasks, runs, waits, reservations or approvals. Execution needs separate review after [vNext increments 10 and 11](agentic-os-vnext-plan.md#increments-1013--decomposition-and-multi-repository-fan-out).
