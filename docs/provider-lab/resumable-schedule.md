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

Gemini attempts start at least 12 seconds apart with 120-second deadlines. The pool is capped at 36 attempts per UTC day and 72 total. A full third primary window fits only when A and B have no retries. Retry-After is a duration in milliseconds after settlement. A single retry pass for transport errors, timeouts, 429 or 503 starts at least five minutes after the primary pass. Three consecutive 429 or 503 outcomes halt the pool. An unfinished window expires after three UTC calendar days.

Coverage reports distinguish primary reservations from retries. A resumed primary window spans UTC dates. Coverage completion means all primary slots were settled, including unknown outcomes. It cannot establish availability, answer accuracy or experiment eligibility. Only actual observations should become scored evidence.
