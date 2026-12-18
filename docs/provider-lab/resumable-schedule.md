# Rehearse benchmark scheduling offline

Run from the repository root.

```sh
pnpm --filter @agent-plane/api exec node --import tsx test/resumable-schedule.demo.ts
pnpm --filter @agent-plane/api exec vitest run test/resumable-schedule.test.ts
```

The demo uses synthetic slot IDs and an injected clock. An HTTP 429 defers other work through the advertised cooldown. The next permitted claim advances to the next primary slot. No timer or provider is connected.

## Scope

Pass a dedicated, private Lab SQLite database to `labSchedule`. Keep it separate from Plane, the scheduled Gemini reservation and the evidence database. An immutable campaign binds a caller-verified target hash, manifest hash, track, budget pool and exact ordered windows. Generate the target hash over workspace, lane, provider route, tool access, requested and resolved model, effort, account scope, login revision, runtime and configuration. The manifest hash covers versioned suites, prompts, grader and schedule. The scheduler checks hash format and immutability. It cannot authenticate the caller or verify external files.

Use the same pool for every campaign sharing one budget, including any replacement target. Never mix tracks in a pool. Supply only opaque slot, case and family IDs from the independent scheduler. Preserve the external order and original IDs. The repository contains no sealed cases or answer keys. External benchmark manifests have not been checked here.

- Gemini uses 24 distinct cases in three equally sized families per window, with balanced family prefixes. Two windows are required in the plan and a third is optional. Subsequent windows start on a later UTC date at least twelve hours after the preceding start, at a different UTC hour.
- Separate coding plans accept ordered selection (3 cases × 3 repetitions), guided (6 × 3), and native or common agentic slots (6 × 2). Each has two windows. One reservation per slot consumes the proposed upper bounds, so no extra coding retries are issued. The caller provides the independently balanced system order and spacing.
- The API is offline only. No approved funding, provider access, live quota or timer is implied. Unknown outcomes must stay unknown.

## Accounting and recovery

Reserve before each simulated start. A committed claim counts immediately, even across crashes. A second worker sees an in-flight claim until settlement or expiry. Expiry charges the original attempt as unknown and advances without retry. A model failure is observed once. A harness fault halts the campaign. Reusing a campaign with a different schedule or scope fails.

Gemini attempts start at least 12 seconds apart with 120-second deadlines. The pool is capped at 36 attempts per UTC day and 72 total. Finish both primary windows before spending remaining capacity on recovery. Open an optional third window only when its entire primary pass fits after recovery. Retry-After is a duration in milliseconds after settlement. A single retry pass for transport errors, timeouts, 429 or 503 starts at least five minutes after that window’s primary pass. Three consecutive 429 or 503 outcomes halt an unscoped pool. Recovery expires with its original window after three UTC calendar days. An expired recovery does not change primary coverage, and recovery settlement does not extend the primary dates in a signed receipt.

Coverage reports distinguish primary reservations from retries. A resumed primary window spans UTC dates. Coverage completion means all primary slots were settled, including unknown outcomes. It cannot establish availability, answer accuracy or experiment eligibility. Only actual observations should become scored evidence.

## Rehearse one controlled claim

`rehearseNext` in `apps/api/src/provider-lab/rehearsal.ts` is disabled by default. Both the caller and an independent owner grant must specify synthetic mode. A trusted simulator receives only opaque slot, family, case and pass identifiers. Supply an isolated scratch database and a simulated timestamp for every invocation. No live transport, login, timer, retry loop or evidence writer is installed.

- Pin the SHA-256 of the entire canonical schedule (`jcs` in core), including its order, campaign, pool, target and manifest. The simulator must match the target and manifest. The caller is responsible for authenticating the grant and simulator independently. A matching hash by itself establishes no entitlement.
- Set an inclusive start and exclusive expiry in milliseconds. A claim needs room for its full deadline. A wait close to expiry requires a fresh grant or ending the rehearsal.
- Use integer request ceilings (daily UTC and total), micro-USD and quota units (both total) with fixed worst-case per-claim charges. Zero per-claim means known zero for that dimension. Omit no fields. Every claim reserves its entire allowance even on interruption, transport failure or retry. The effective cap is the smallest of these ceilings and the existing track cap. These are simulated reservations. They do not establish actual spend or enforce a provider quota.
- Use identical budgets across a pool. The first bounded reservation transaction pins the policy, including when it defers the start. A pool with prior unbounded charges cannot be converted. A mismatched or unbounded worker fails closed. A renewed grant cannot reset the pool.
- Settlement returns only synthetic status and outcome metadata. An exception or malformed reply becomes a campaign-stopping harness fault. A model failure remains visible and the campaign can continue. A reply reaching the deadline counts as timeout unless it identifies a harness fault. The synchronous fake reports simulated elapsed time. No wall-clock cancellation is implied.

Run `pnpm --filter @agent-plane/api exec vitest run test/rehearsal.test.ts test/resumable-schedule.test.ts` for the synthetic claims, stop rules, budget and restart scenarios. The limits in tests are examples. A real executor still needs independent authorization, verified access, provider-enforced cost and quota bounds, cancellation, and separate review of measured evidence.

## Share a synthetic account budget

Supply `grant.account` with an independently reviewed opaque account hash, cumulative requests, daily requests, micro-USD and quota caps. Give each target its own pool in the same SQLite database. Per-target limits remain active. A committed claim charges both scopes at worst-case rates. Treat interruptions as spent. This mechanism does not cover external executors or establish real spend.

With the account grant, each group of three consecutive 429s pauses new reservations for 5, 10 and then 20 minutes. Honor longer provider cooldowns. The fourth group stops automated recovery. Grant validity and remaining budget still apply after a pause. Keep unscoped rehearsals on the original stop policy.

Run `pnpm --filter @agent-plane/api exec vitest run test/rehearsal.test.ts test/resumable-schedule.test.ts` to exercise the shared ledger with synthetic inputs.
