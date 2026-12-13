# Provider Lab V2 paired comparison

Run from an isolated checkout with the pinned dependencies.

```sh
pnpm --filter @agent-plane/api exec node --import tsx src/bin/operator-compare.ts "$INPUT"
```

This is an offline review of trusted, sanitized records. It never runs an inference, writes a claim, changes the Gemini timer or issues a routing approval. Use a private regular input file up to 16 MiB. Never include credentials, transcripts or raw caches.

## Find new challengers

Set `mode` to `queue`, `batch` to the complete batch from [discovery](operator-live-discovery.md), `target` to the exact baseline OperatorTarget from that batch, and `effort` to the shared setting. For example, select `gpt-6.2-sol` on the Codex plane scope and `low`. A newly listed `gpt-6.3-astra` in that scope appears automatically, along with any other additions. A repeated scan with an updated previous inventory produces no duplicate nominations. The command recomputes freshness at read time. Null partial batches are rejected. No account, runtime or lane is inferred.

An advertisement leaves access unknown. Supply independently trusted current observations in the batch only if available, including denials. A CLI run alone cannot establish Plane launch support. Use `workspace_identities.id` consistently for Plane-backed inventories.

## Compare recorded attempts

Use the [Comparison input type](../apps/api/src/provider-lab/paired.ts) and the [synthetic example](../apps/api/test/operator-paired.test.ts). Keep the same batch, target and effort. Set mode to `compare`. Specify taskKind, suiteVersion, the unique fixture IDs and the limits agreed before the experiment. Each fixture ID must bind identical content and verifier on both sides. Include both baseline and challenger objects with selector, independently established resolvedModel and all OperatorTrial attempts in chronological order. Records must come from the same experiment. IDs alone cannot prove provenance, completeness or age. There is no automatic import from production.

Minimum pairs, minimum pass fraction, maximum per-task p95 in milliseconds, total request limit and maximum combined API USD are required. Declare the USD limit even for subscriptions, where measured USD is unknown and the request limit applies. These retrospective limits cannot reserve a live budget. Independent authorization and atomic reservations are still required for any future live run.

Retries count towards requests and measured cost. Per-task latency sums attempts before the nearest-rank p95. Missing trials, denied or skipped tasks, unavailable launch or effort support, unconfirmed resolution or reported effort, missing API prices and breached limits block comparison. Client configuration cannot fill reported effort. Exit 0 means a queue was read or evidence was comparable, 2 means blocked comparison and 1 means invalid input. A comparable report does not select a winner.
