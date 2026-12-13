# Ergo on Bedrock Direct — offline repair replay

Run from the repository root.

```sh
pnpm --filter @agent-plane/api exec node --import tsx src/bin/ergo-direct-demo.ts
pnpm --filter @agent-plane/api exec vitest run test/ergo-direct.test.ts
```

The demo uses invented answers and timings. It makes zero AWS requests and needs no profile, credential, model access or deployment. This is a separate route from both the AgentCore adapter and OpenRouter. The [December evidence](evidence-2026-12-04.json) motivates testing these task families. Its aggregate results cannot populate individual samples or establish an exact serving model.

For suite `ergo-direct-repair-v1`, `ergoPrompts()` supplies three constrained patch-selection tasks. Supply one synthetic reply per case to `replayErgo` under a distinct fake window ID. Each choice maps to a locally implemented expression checked against fixed boundary examples. No generated code runs. Returned reports omit the answer text.

Count one sample per task. The three repairs have 4, 5 and 4 checks respectively. A valid stock repair that misses the upper cap earns 4/5 in check diagnostics but fails the mandatory gate and receives binary quality zero. Invalid expressions, timeouts and unavailable service each get their own outcome and no functionality score. Slow answers retain their score. Safety stays unknown, default effort is implicit and measured cost stays unknown.

This only tests selection among constrained repairs. It cannot qualify open-ended coding, production routing or a live trial. A live comparison would need separately approved exact targets, immutable suite and held-out cases, independent verification, request and spend reservations, and a provider transport. Do not reuse the synthetic target ID or the AWS reliability budget.
