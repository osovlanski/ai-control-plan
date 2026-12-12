# Intelligent Operator V2

Proposed roadmap · 2026-12-12 · baseline 8ffab5c (#437) · coordination in ai-control-plan

For each task, recommend a runnable model and effort with an explanation, estimated cost and fallback. For complex work, show whether a split improves the estimate after handoffs and verification. Keep the existing route authoritative during evaluation. Merging this document grants no runtime permissions, spend or deployment.

## Starting point

- [#437 evidence](autopilot/p0-daily-driver-readiness.md) records a CLI ahead of Plane 1008f03 and a Codex agent-user exclusion. Recheck both on the host. Track runtime cap display separately in [#438](https://github.com/osovlanski/ai-control-plan/pull/438).
- [Account routing](operator-routing.md) intersects configured selectors with optional fresh Codex evidence. [Catalog refresh](../apps/api/src/modules/jobs.ts) supplies metadata. A public listing, cached CLI list, alias or separate API login cannot establish subscription access.
- [Routing](../apps/api/src/modules/router.ts) normally chooses an assistant before committing K13. Preserve the cost path and explicit overrides. [Effort application](../packages/core/src/effort.ts) currently accepts Claude profile choices behind an opt-in. Check the effective decision separately from configured flags.
- The [scheduled lab](../apps/api/src/provider-lab/autopilot.ts) evaluates approved Gemini models. Preserve its limits and the [v1 status contract](contracts/provider-lab-status-v1.md). Keep historical [imported results](provider-lab/evidence.md) attributed to their original protocol.
- Reuse [subtask links](../apps/api/src/modules/subtasks.ts) and [parent estimates](../apps/api/src/modules/parent-estimates.ts). Follow [qcq-06](agentic-os-qcq-06-plan.md) and [vNext increments 10–11](agentic-os-vnext-plan.md) for verdicts and fan-out. Track related work under p1-5-effort-cohorts and qcq-06-decomposition-overhead in the [backlog](progress/backlog.yaml).

## Proposed internal handoff v1

The first implementation PR owns shared types, validators and fake fixtures in packages/core. These records stay internal to one workspace. Version any later wire change separately under the repository contract rules.

| Record | Required fields | Decision |
| --- | --- | --- |
| Target | workspace, provider, assistantId, account group, accountKind, runAs, selector, login revision, runtime revision | Exact match. Use an opaque local revision for login changes. Never derive it from token contents. |
| Observation | target, source, observedAt, expiresAt, access (verified, denied, unknown), launch (supported, blocked, unknown), supported effort values and evidence | Separate permission from launch capability. Empty effort evidence means provider default only. |
| Trial | target, resolved model if known, effort requested and reported, task kind, suite version, fixture ID, outcome, verification, latency, tokens, quota and cost with provenance | Keep denied, skipped, timed out and failed cases in the report. Unknown measurements stay null. |
| Proposal | target, effort or provider default, evidence IDs, policy revision, reasons, alternatives, expiry, proposed or approved state | Bind approval to the exact scope and recheck at launch. Store applied and observed values separately. |

**Eligibility.** Collect advertised candidates daily and on demand from configured accounts. Deduplicate by target. Treat GPT-6.3 as an unverified example until the actual selector and account are confirmed. Accept current same-login evidence or a scoped owner attestation. Reject future, expired, wrong-lane or mismatched observations. A fresh denial suppresses promotion until resolved. On account change invalidate associated evidence. Recheck alias resolution before reusing trial results.

**Transitions.** Discovery can produce unknown access. Only verified access with supported launch, an approved lab policy, permitted data and reserved budget can enter a live trial. A successful trial can propose a route. Only explicit owner approval plus existing activation, policy, capability and quota checks can enable it. Quarantine regressions and revoked access. Unknown access excludes new automatic promotions. Preserve legacy routing when V2 is off.

## Delivery order and acceptance

| Step | Owner and dependency | Evidence required to advance |
| --- | --- | --- |
| 0. Host inventory | Claude on OCI, parallel with design | UTC receipt per lane with running and checkout revisions, account kind, advertised selectors, access source and freshness, launch capability, effective K13 gates and effort evidence. Mark missing evidence unknown. |
| 1a. Shared records | Coordination session after design review | Validate fake positive, denied, expired, future, wrong account, wrong lane and changed-login cases. Round-trip records without credentials. No wire or runtime changes. |
| 1b. Discovery | Codex discovery after 1a | Offline adapters and a dry run report additions, removals and unchanged entries. Repeat input produces no duplicate work. Cached lists alone never verify access. No configuration writes. |
| 2. Lab V2 | Codex lab after 1a, parallel with 1b | Fake runner consumes fixtures, skips denied or unknown targets, handles concurrent claims, restart, budget exhaustion and 429s. Preserve Gemini daily limits and v1 readers. Connect discovery after 1b. |
| 3. Joint routing | Coordination after 1b and 2 | Replay identical tasks against current and proposed routes. Exclude hard failures before scoring. Demonstrate cross-assistant winner, override, exhausted quota, unsupported effort and no eligible candidates. Zero dispatch changes in shadow. |
| 4. Planner preview | Codex planner after 3 | Compare single and split estimates. Show per-child target, effort, dependencies, files, verification and overhead. Reject cycles, nesting, excessive children and conflicting writes. Preview creates zero tasks, runs or reservations. |
| 5. Execution | Separate review after 4 and vNext verdict and fan-out prerequisites | Approved single-repo plan only. Test idempotent resume, cancellation, failed dependency, partial verdict, approval boundaries and aggregate spend cap in isolation. |
| 6. Escalation | After 5 | Bound retries by attempts, time and total cost. Never escalate through an approval refusal. Distinguish failed verification from infrastructure failure. |
| 7. Feedback | After comparable evidence exists | Compare fresh cohorts by task kind, model, effort and runtime. Withhold weak evidence. Show regression and rollback on a held-out replay. |
| 8. CLI and Web | After stable read contract | Show recommended, selected, requested and reported model and effort, missing evidence, cost, exclusions and fallback consistently. Test CLI, mobile and older Plane responses. |

## Evaluation and rollout

Use synthetic or explicitly permitted fixtures for classification, Hebrew, planning, coding, debugging, tests, review and tool approvals. Compare the incumbent and challenger on identical inputs with independent deterministic checks. Set minimum sample size, quality floor, latency limit and spend ceiling per suite before live use. Missing limits block paid experiments. Reserve request and spend budgets atomically before calls, including retries. Never repurpose AWS reliability funds.

Report verified successes over attempted tasks, blocked counts separately, p95 latency, interventions and total measured cost including retries divided by accepted tasks. A zero denominator or missing prices yields unknown. Separate estimated spend and subscription quota. Prefer single-run when split benefits are uncertain.

Start offline, then shadow, then a separately approved limited rollout per target. Before live use confirm adapter support for each effort and verify what the provider reports. Stop new V2 starts on access loss, policy mismatch, budget breach or verification regression. Disable V2 and restore existing routing for eligible targets while preserving denials, audit history and existing run decisions. Never restart Plane or change trial windows as part of these workstreams.

## Client effort telemetry

The existing `run.started` event can carry `payload.clientReasoningEffort` with a known `value`, its `source` and its `scope`. Each observation describes the client at that moment. It cannot confirm which effort the model executed.

| Source | Scope | Evidence |
| --- | --- | --- |
| `codex-app-server.thread/start` or `codex-app-server.thread/resume` | `thread` | The opt-in transport reads `result.reasoningEffort` from the matching RPC response. A resume must return the requested thread. |
| `claude-code.system/init` | `next-request` | Claude Agent SDK 0.3.238 exposes optional `init.effort` after client overrides and downgrades. Only some hosts publish it. A new init for the same session can change this setting. |

Missing, null and unrecognized values leave the field absent. The default Codex SDK 0.154.0 JSONL stream has no effective effort field. Config files, launch options, token counts and transcripts are never used to fill gaps. No additional calls or grants are required.

This telemetry never populates `payload.effort` or `runs.effort_reported`, supersedes an effort applied by Plane, establishes launch support or changes K13 cohorts or routing. Trial reported effort remains unknown without separate provider evidence.

## Session handoffs

Use latest origin/main in an isolated worktree, check open PRs and AGENTS.md, and open focused draft PRs with test evidence. Leave production, public Gateway, CI/CD, the AWS lab and Autopilot windows with their current owners.

### Claude project · run now

Perform a read-only OCI inventory for step 0. Compare the running Plane, CLI and checkout revisions. Inspect only sanitized effective settings, existing routing evidence and local capability information for Plane and agent lanes. Report Codex agent-user eligibility, GPT-6.3 access and its evidence, Claude availability, K13 activation gates, applyEffort, requested versus reported effort, and the last scheduled lab result. Return a UTC table with verified, denied or unknown and the smallest next check per gap. Do not expose secrets, account identifiers, prompts or transcripts. No provider calls, task creation, login changes, edits, restarts or deployments.

### Codex discovery · after 1a

Implement step 1b against the merged records. Own discovery modules and focused tests. Start with Codex and Claude fixtures plus an unsupported-provider case. Prove the same selector can be verified on one account and unavailable on another. Leave shared types, lab, router and timers untouched.

### Codex lab · after 1a

Implement step 2 behind an offline entry point using the merged fixtures. Own provider-lab modules and focused tests. Demonstrate one permitted trial and explain all exclusions. Preserve existing live Gemini behavior. No new live executor, scheduler changes or routing writes.

### Codex planner · after 3

Implement step 4 as a pure preview with synthetic prompts and the existing estimate semantics. Show one trivial single-run case and one split case with different eligible models, including handoff cost. Leave dispatch, persistence and approval paths untouched.

## Step 1a implementation notes

[Internal records](../packages/core/src/operator-records.ts) and [synthetic fixtures](../packages/core/test/fixtures/operator-records.ts) provide the common input for discovery and offline lab work. Use the exported guards on sanitized JSON before ingestion. Reject invalid batches before evaluation. The guards check shapes and consistency only. Producers must independently establish source trust and supply opaque local identifiers. Never forward raw provider JSON, credentials or identifiers derived from credentials. Rotate the login revision when identity changes. Use canonical UTC timestamps with milliseconds.

Call `operatorEvidence(target, observations, nowMs, effort)` with all current records in scope, including denials. The helper ignores unrelated, malformed, expired and future records. A fresh denial wins over launch blocks. A block wins over positive evidence. A positive needs both access and launch support in one record. Pass null for provider default. An explicit effort needs matching runtime or owner evidence. A verified result alone cannot authorize a trial, approval or dispatch. A proposal's approval reference must be checked independently against the current scope and policy.

The synthetic fixtures reproduce three distinctions from the December inventory. A cached selector stays unknown even if advertised efforts exist. A different execution lane can block the same selector for multiple reasons. A completed run can establish access while reported effort and spend remain unknown. Fixtures never certify live access.
