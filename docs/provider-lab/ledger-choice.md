# Shadow comparison from case receipts

Run the example with synthetic test inputs using `pnpm --filter @agent-plane/api exec vitest run test/operator-ledger-choice.test.ts`. Some tests simulate a measured producer to exercise the trust boundary. They establish no provider result.

Call `compareLedger` once per subtask and task family. A reviewer supplies independent pins for each batch digest, tool, tool access and resolution verification, plus the common suite, grader, manifest hashes and ordered case IDs. Never derive these pins from the store being evaluated. See [storage](evidence-store.md) and [case metrics](case-result.md). A digest detects changes against the reviewed receipt. The store cannot authenticate an upstream producer or verify a provider claim.

## Lab review crosswalk (December 13)

- F1–F2. Outages count against delivery. Fail closed on unknown applicable safety or mandatory checks. Optional credit remains diagnostic.
- F3–F5. Rebuild scores from pinned batches and check freshness at comparison. Expired latency or cost becomes unknown. Quota policy requires fresh quota. Core contracts are internal TypeScript. A signed ingestion path and public Cockpit schema remain future work.
- F6–F7. The [Gemini recount](gemini-2026-12-13.json) is historical. Evaluate each family against a complete manifest. Scheduling and retries belong to the separate offline scheduler.
- F8. Joint replay still checks inventory, owner approvals and explicit effort. This function does not dispatch, feed the live planner, or grant rollout eligibility.

The experimental screen requires eight distinct cases, two or more complete windows on different UTC dates, adjacent starts at least 12 hours apart at different UTC hours, and 75% availability. These are minimum conditions. Existing replay rules and caller-specified risk floors can still exclude a candidate. Eight perfect distinct cases give a Wilson lower bound near 0.676 even after two repeats. The coding micro-suite remains screening only.

The comparison uses mandatory and end-to-end lower bounds in the quality and reliability score slots. The diagnostic summary retains raw rates and window statistics. The optional quota term uses units per answer. Compare only commensurate units. A tie returns no winner. Sensitivity varies the base weights individually by 10% with the quota allocation fixed. Existing critical profile floors remain unchanged pending policy review.

## Per-phase shadow planning

Call `previewLedgerPlan(args, store)` from `operator-optimized-plan.ts` with the same context, files, history and profile options as [optimized preview](../operator-profiles.md). Supply a reviewed `{ suite, policy }` per slot in `args.evidence`. Each policy holds the slot's independent receipt pins and a baseline preference. The caller must bind each suite to its intended phase, especially when both code and tests classify as coding.

Each phase uses the parent's clock, approvals, inventory, overrides and budget. Profiles adjust the preference while preserving the risk tier and quota policy. Missing batches, rejected receipts and ties leave a phase unselected. The decisions include comparison diagnostics even when the plan falls back. In particular, a strict critical floor of one cannot be reached with a finite Wilson lower bound. A profile that weights latency requires a known p95. The planner still needs comparable history and known write sets before it can recommend a split.
