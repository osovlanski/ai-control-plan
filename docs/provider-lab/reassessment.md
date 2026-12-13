# Offline Provider Lab reassessment

Run from the repository root with synthetic data.

```sh
pnpm --filter @agent-plane/api exec node --import tsx test/lab-reassessment.demo.ts
pnpm --filter @agent-plane/api exec vitest run test/lab-reassessment.test.ts
```

Call `reassessLab` on each inventory refresh with a trusted snapshot, all current Operator observations (including denials), an injected clock in milliseconds and previously acknowledged review keys. The library computes review recommendations only. No timer invokes it yet. It never contacts a provider, dispatches work, changes routing or reserves quota.

Provide one row per target, resolved model, effort, task kind and suite. For an existing selector supply its last measured [Lab report](vectors.md), original suite limits, exact proposal, previous resolution and measurement validity interval. The report ID must be the [vector binding](../operator-vector-choice.md) for those exact inputs. Only the runtime revision and resolved model may change across a paired comparison. Treat a distinct selector, login, lane, effort or suite as a separate row with its own history. History validity differs from approval validity. No approval is reused.

- `review` requests human evaluation of a new target, changed resolution or runtime, expired report, incomplete evidence or observed recovery. A slower response alone does not trigger a retry.
- `hold` includes current qualification and known quality shortfalls. A failed quality floor waits for a scope change or expiry. A service outage waits for a fresh independent successful trial from the exact scope, a scope change or expiry. Access alone cannot prove recovery.
- `blocked` preserves current access denials, launch blocks, unknown access, unverified explicit effort, unresolved models and failed safety checks. Unknown safety in partial history can prompt human investigation but can never authorize a trial.
- `duplicate` suppresses another recommendation for the same target and prior evidence batch. Store acknowledged keys outside this pure function until a new batch or scope replaces them. Without that caller-managed set, deduplication applies only within one scan.

Never feed review recommendations into routing as positive evidence. A live experiment would independently require owner approval, suite limits and budget controls.

The offline discovery lab calls this scan on each refresh of its synthetic coding suite. Only current advertised targets enter the report. Supply trusted scoped snapshots in the optional history argument and acknowledged keys separately. Without a verified resolution, the CLI reports blocked candidates. Removed targets stay outside the scan. Recommendations have no effect on existing fake trial claims.
