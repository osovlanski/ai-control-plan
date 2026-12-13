# Operator V2 offline subtask comparison

Run the synthetic comparison from the root.

```sh
pnpm --filter @agent-plane/api exec node --import tsx test/operator-vector-choice.demo.ts
pnpm --filter @agent-plane/api exec vitest run test/operator-vector-choice.test.ts
```

For each planner child, call `compareSubtask` with the child's [joint replay snapshot](operator-joint-routing.md), sanitized Lab vectors and a policy selected for that child. The return value can populate its planner shadow entry. Existing routing, approvals and Fable evaluation hints are unchanged. There is no automatic invocation, dispatch, projection of CLI access into Plane, or provider call.

The demo simulates future Bedrock Direct Ergo and Gemini runtimes with provider-default effort. The invented prices, scores, manifests and approvals only exercise decision logic. The same candidates yield four results. A cost-sensitive background job accepts slower Gemini with lower functional coverage. A strict job requires full quality on answered cases and chooses Ergo. A latency-weighted child also prefers Ergo. A 500 ms p95 ceiling rules out both. Neither provider gains eligibility in today's Plane. Bedrock AgentCore evidence cannot stand in for Bedrock Direct.

## Inputs and scoring

- The caller supplies a trusted vector batch from the same versioned fixtures and an independently authorized joint snapshot. Use `vectorTargetId(proposal, resolvedModel)` for the sample target key and the joint suite version as the vector suite. The key binds the exact target, effort, resolved model, task kind, policy revision and sorted approved trial IDs. It does not authenticate input. Mint trial IDs before collecting samples. Reusing trial IDs after fixture changes, manually reassigning an old aggregate or treating a synthetic fixture as authorization invalidates the comparison.
- Joint eligibility is checked first, including owner approval, budget, launch, policy, exact scope and reported effort. Safety and mandatory checks must explicitly pass. Supply the original observation lifetime to labVectors as its third argument {observedAtMs, expiresAtMs}. A missing lifetime, future observation or expired vector blocks comparison at the joint snapshot time. Missing or ambiguous vectors, insufficient answers, fewer than two windows, unknown reliability, invalid metrics or unmet floors exclude a candidate. The Lab producer must emit null reliability for incomplete windows. Require availability and reliability of 1 as well as quality of 1 for a fully successful cohort.
- Set nonnegative relative weights for quality on answered cases, availability over all attempts, worst complete window quality including failures, p95 latency of answers and measured USD per answer including failures. The last two use `1 / (1 + measurement / scale)` with the joint suite latency scale and policy cost scale. The returned contributions sum to the score. Missing prices are allowed only with zero cost weight. Existing explicit lower-estimate preference still takes precedence.
- Omit the optional latency ceiling and set latency weight to zero to ignore speed. Relaxing a functional floor never relaxes safety, owner approval or verification. Declare comparable cases, policy and sample minimums before reviewing results. A shadow winner is a comparison within that cohort, with no authority to run a task or spend.
