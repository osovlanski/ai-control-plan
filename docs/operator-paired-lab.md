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

## Codex subscription pilot preflight

The pilot runner has no production transport registered. From the pinned checkout run the read-only check on two trusted, sanitized regular JSON files. This never opens a budget ledger, logs into Codex, launches a model or changes Plane. Status 0 means the supplied facts passed offline checks, 2 means blocked, and 1 means unreadable or invalid input. A file cannot establish trust or enable a launch.

```sh
pnpm --filter @agent-plane/api exec node --import tsx src/bin/operator-codex-preflight.ts "$POLICY" "$PROBE"
```

Use the types and synthetic example in [codex-pilot.ts](../apps/api/src/provider-lab/codex-pilot.ts) and [the tests](../apps/api/test/operator-codex-pilot.test.ts). Do not promote synthetic data into a real policy.

- The first input is a proposed PilotGrant. Leave approved false until independently authorized. Targets are the exact Sol and Astra OperatorTarget records in that order, differing only by selector. Use the immutable workspace ID, subscription account group, opaque login revision, plane lane and actual runtime revision. Never use raw account identifiers.
- The second input is a Probe. Scope is the actual baseline target. cacheRevision must come from the cache writer's client_version. Never change the asserted CLI revision to hide a mismatch. Use a complete discovery batch plus trusted scoped observations, including denials. If #455 rejects the cache, leave batch null. Supply null for unknown quota or an unavailable enforcement bound. reportsEffort is false for client-side configuration alone.
- The fixed codex-low-v1 suite alternates order over three synthetic JavaScript checks (boundary, filter and nullish), one attempt per model per case. No repository inputs, retries or user prompts. This is a smoke test. Three pairs cannot justify promotion.
- The proposed owner limits are six daily requests, three matched pairs, all checks passing, maximum p95 of 60000 ms and zero paid API USD. maxP95Ms also caps each request. No quota allowance is assumed. The owner sets dailyQuotaBps in basis points of subscription quota and the transport must enforce maxQuotaBpsPerRequest. Unknown capacity, an unavailable hard bound or missing provider effort reporting blocks this pilot.
- A future trusted host integration must supply a single durable local lab-only SQLite ledger shared across workers, independently validated grants, current capability checks, a bounded single-turn transport and server-side effort and resolution evidence. No nested transaction. The immediate transaction holds six requests and their entire quota ceiling before the first launch. It retains the hold through interruption and defers repeats for the UTC day. The account cap spans runtime and login rotations. The ledger covers this pilot only. Recheck external quota and other consumers independently. Stop on provider denial, rate limit, timeout, revocation or scope change. There is no background schedule or routing mutation.
