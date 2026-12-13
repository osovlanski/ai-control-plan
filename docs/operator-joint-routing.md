# Operator V2 joint routing replay

Run the synthetic [phase 3](intelligent-operator-v2.md) comparison from the repository root.

```sh
pnpm --filter @agent-plane/api exec node --import tsx test/operator-joint-routing.demo.ts
pnpm --filter @agent-plane/api exec vitest run test/operator-joint-routing.test.ts
```

The [replay](../apps/api/src/modules/operator-joint-routing.ts) returns the existing assistant-level `route()` decision unchanged. In the first fixture, quota headroom favors fake Claude. At equal verification rates, lower synthetic latency favors fake Codex at high effort in shadow. The remaining examples cover a pin, exhausted quota, advertised-only effort, expired evidence, a denial, CLI access without launch support and no approved choice. There is no dispatch, database, clock read, provider call or activation path.

## Reading the result

- Supply sanitized snapshots for one task. The caller supplies current inventory and model resolutions, existing route policy failures and budget, all observations including denials, and a separate trusted index of current owner approvals. Each approval reference must resolve to the exact approved proposal, including policy revision, task kind, effort, evidence IDs and expiry. The example uses synthetic approvals. The replay cannot establish source trust.
- The assistant verdict, selector, overrides, context requirement and exact account, lane, login and runtime must all agree. `operatorEvidence` checks access, launch and effort support. Each referenced trial must match the current resolved model, fixture, suite, task kind and requested and reported effort. At least one verified pass is required. A changed alias or missing resolution prevents reuse. The [offline lab](../apps/api/src/provider-lab/offline.ts) leaves resolution and reported effort unknown. Its pass alone cannot qualify an explicit effort. A provider-default alternative needs its own approval and trial.
- Only eligible pairs receive scores. K13 profile weights and sample-size weighting apply to verified fraction, mean latency and measured USD per pass across attempts. Latency uses the suite scale and USD uses the K13 per-task scale. Missing dimensions carry no weight. These synthetic metrics stay outside production telemetry. Estimated USD comes separately from a matching API selector quote. Unknown cost stays null and blocks admission under a cap. A cost preference sorts by estimated USD first, then score, evidence coverage and canonical target/effort order.
- The first remaining choice is `proposed`, followed by ranked `alternatives`. If all fail, `proposed` is null and `exclusions` gives the reasons. The incumbent stays authoritative throughout.

## Future quality evaluations

The advisory `futureCandidates` list tracks Claude Fable for evaluation even before a license or a concrete selector exists. High-effort tasks prioritize that evaluation. The family can be absent from the scoped inventory, awaiting qualification, or excluded when every observed target has a rejected proposal. The list grants no access and triggers no trial. Aliases and long-context selectors retain separate evidence requirements. Once a Fable choice ranks, it leaves this list and competes on the same measured criteria as every other model. There is no assumed quality score.
