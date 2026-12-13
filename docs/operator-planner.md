# Operator V2 planner preview

[Step 4](intelligent-operator-v2.md) is an offline comparison. Run the synthetic examples from the repository root.

```sh
pnpm --filter @agent-plane/api exec node --import tsx src/bin/operator-planner.ts
```

A typo stays single. The parser checklist estimates $2 for one run versus $1 for the split ($0.50 + $0.25 + $0.25 in handoffs). The two children request different models and efforts. Each has a verification step. The dependent path takes 12 synthetic seconds, including one second of command checks.

## Prose preview

[decomposePrompt](../apps/api/src/modules/operator-decomposition.ts) proposes a sequence from a narrow set of English or Hebrew imperatives. It accepts at most 4096 characters on one line. Try the last two examples from the same command.

- Improve the mobile command shell, fix its responsive layout, add tests and review the implementation.
- שפר את מעטפת הפקודות בנייד, תקן את הפריסה, הוסף בדיקות וסקור את המימוש.

Both examples group related edits under `code`, then propose `tests` and a read-only `review`. Each phase depends on the preceding one. The examples use three separate synthetic targets. Their $1.50 total includes $0.375 in handoffs, compared with $2 for one run.

[previewPromptPlan](../apps/api/src/modules/operator-planner.ts) accepts the original prompt, scoped planner inputs and optional `files` keyed by writing phase. Supply a trusted replay for the full summary and each generated goal, using the IDs returned by `decomposePrompt`. Task kinds come from the unchanged V1 classifier. Hebrew may classify as general. Phase labels describe the plan only.

No paths are inferred from text. Missing paths leave the proposed children visible but withhold the combined estimate and split recommendation. Conflicting or invalid paths are rejected. Unrecognized clauses, reversed phases, common negations, conditionals and excessive children fall back to one goal. The parser cannot establish intent or enforce read-only access. This preview never calls a model, executes changes or grants authority.

## Checklist inputs and trust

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

## Local shadow preview inside aos shell

At a mission or inbox list prompt try either request below. The leading slash matters. Ordinary requests keep the existing create and confirm flow.

```text
/plan Improve the mobile command shell, fix its responsive layout, add tests and review the implementation.
/plan שפר את הממשק, הוסף בדיקות וסקור את המימוש
```

The command runs locally. The normal shell still reads its mission list. The plan does not submit the prompt, create tasks, dispatch, reserve quota or call a provider. Each recognized phase has dependencies, a check and an effort hint. The classifier receives the corresponding English imperative for recognized steps, preserving the original text for display. The parent still uses the existing classifier. Unsupported phrasing stays a single task. Without trusted evidence no model is suggested. The shell does not know file ownership or historical costs, so even a fully routed outline cannot recommend a split.

### Optional evidence replay

```sh
aos shell --repo "$REPO" --plan-dir "$PRIVATE_DIRECTORY" --plan-workspace "$WORKSPACE_ID"
```

Supply a trusted private directory with two independent, regular single-link JSON files (8 MiB each at most). No live exporter or automatic credential lookup is used for the preview. The operator must verify source authenticity, completeness and workspace identity before use. The ID is the Plane workspace identity, separate from the display name. Choose the same repository alias or path as the snapshot. Add `--run-as agent` only for an agent snapshot. The snapshot is reloaded for every preview and expires after five minutes. A changed repository, workspace or lane requires fresh matching evidence.

- `snapshot.json` follows [PlanSnapshot](../apps/cli/src/shell-plan.ts). Include observedAt in UTC, repo, repoPathAllowed, workspace, runAs, policyRevision, assistants with manifests and policy failures, cooldowns, inventory with resolved models, observations including denials, suite, trials and proposals. Encode cooldowns and any assistant modelFailures as arrays of string pairs. Use a numeric remainingUsd, null for unknown (blocks ranking), or the literal string `uncapped` for a confirmed absence of a cap. Exclude raw provider data, prompts and account identifiers. Use only opaque group and revision labels.
- `approvals.json` is a separately verified array of current approved OperatorProposal records. Never populate it by copying proposals from the snapshot. An empty array grants nothing.

All phases use the same policy snapshot and suite. Each phase independently checks its task kind, verified access, model, effort, trials and matching approval. The preview is a local replay. It does not represent the live Plane decision. A Fable evaluation hint never grants access. See the [test fixture](../apps/cli/test/shell-plan.test.ts) for synthetic inputs.

If the whole request is classified as review or general while its recognized phases contain edits, the preview withholds the parent model. A review approval must never cover implementation.

A split can retain diagnostic overhead and warnings even when its cost comparison is unavailable. In this case `split.totals` is null. Consume totals only when `comparisonMetric` is present. Unknown cost is never a saving.
