/** Versioned boundary consumed by read-only observability clients such as Cockpit. */
// 1.1 (additive, backward-compatible): Execution Harness durable reads —
// `sessions.read`, `verification.read`, `approvals.read`. Existing 1.0 clients
// keep working; the new capabilities gate the new endpoints only.
// 2.2 (additive, backward-compatible, K18): `decisions.read` for
// `GET /api/decisions` (M16 Decision Service records). Existing clients keep
// working; the new capability gates the new endpoint only.
// `NORMALIZED_EVENT_VERSION` stays 1.0 — a decision record is not a
// normalized event and does not change that contract.
// 2.3 (additive): default-off session input, receipt/capability reads under
// `sessions.read`, and input commands under `commands.write`.
// 2.4 (additive, M4): `registry.read` for `GET /api/registry/assets` and
// `GET /api/registry/changes` (cached Cockpit registry v1 snapshot). Credentials
// minted before 2.4 lack it and get 403 there until rotated.
// 2.5 (additive, M1): `usage.write` for `POST /api/usage/records`, the
// idempotent UsageRecord ingestion boundary, and `runs[].compositionRevisionId`
// on `GET /api/tasks/:id` (null for runs with no composition). Credentials
// minted before 2.5 lack `usage.write` and get 403 there until rotated.
// 2.6 (additive, M2 Composer preview): `POST /api/tasks/:id/compose` and
// `POST /api/tasks/:id/composition/opt-ins` under `commands.write`, and
// `GET /api/tasks/:id/composition` under `tasks.read`. No new capability. With
// `composer.enabled` false (the default) the three routes answer 404
// `composer_disabled` and every other route is unchanged.
// 2.7 (additive, M6 S3): `telemetry.read` for `GET /api/composition/asset-usage`,
// the asset usage v1 feed Cockpit pulls (M10). Credentials minted before 2.7
// lack it and get 403 there until rotated with `--capabilities`. A browser
// session does not need it, so `open` still accepts such a credential.
// 2.8 (additive, O6 S1): `memory.read`, reserved for `GET /api/memory/proposals`
// (memory v1 proposal feed, Cockpit pulls; route lands in O6 S5). Separate from
// `telemetry.read` because proposal bodies are memory content, not counts.
// Browser-optional like `telemetry.read`; credentials minted before 2.8 lack it
// and get 403 on the feed until rotated with `--capabilities`.
// 2.9 (additive, shell view part B slice B3): `stage: { value, rule }` on every
// `GET /api/tasks` element and every SSE `state` frame (task-stage v1,
// docs/contracts/task-stage-v1.md), derived in core by `deriveStage`. No new
// route or capability; a client written before 2.9 ignores the field.
// 2.10 (additive, Agent Runtime Registry PR 3, agent-runtime v1, docs/contracts/agent-runtime-v1.md):
// `GET /api/runtimes/catalog` and `GET /api/assistants/:id/lifecycle` (`tasks.read`), a
// `lifecycle` field on every `GET /api/assistants` element, and the operator disable overlay
// `POST /api/assistants/:id/disable` / `enable` (`commands.write`). Every earlier field keeps its
// meaning (`enabled` is still config `enabled`). No new capability, so no credential rotation.
// 2.11 (additive, Agent Runtime Registry PR 4, agent-runtime v1.1): `POST /api/assistants/:id/test`
// (`commands.write`), the credential-free, quota-free conformance probe that writes one version-bound
// `runtime_conformance` row; `core.auth.state` gains `unknown` (installed, sign-in not verified;
// ineligible like every state but `ok`); a runtime that requires conformance is routed only with a
// passing row for the observed CLI and descriptor version (no shipped runtime requires it).
// 2.12 (additive, tlm-02a): `GET /api/tasks/:id/provenance` (`sessions.read`), the cross-record
// joins of a task's runs, routing decisions, dispatches, checkpoints, handoff records and Harness
// envelopes, each naming its source (`inferred` joins follow the rules the response states).
// No earlier response changes; no new capability.
// 2.13 (additive, tlm-02b): task links to GitHub issues and pull requests. `GET /api/tasks/:id/links`
// and `GET /api/task-links?repo=&number=` (`tasks.read`); `POST /api/tasks/:id/links` and
// `DELETE /api/tasks/:id/links/:linkId` (`commands.write`). Each link lists its evidence by source:
// `operator` (a recorded claim, not checked against GitHub), or `autopilot_publication` /
// `autopilot_duplicate` derived from the P0-5 records. No earlier response changes; no new capability.
// 2.14 (additive, mcp-api-grants, docs/adr/mcp-connector.md): capabilities `tasks.create` and
// `tasks.start` gate `POST /api/tasks` and `POST /api/tasks/:id/start`; `commands.write` implies
// both, so every existing credential and browser session keeps working. Both routes take an
// optional `idempotencyKey` (same key + same input replays the first response with `replayed: true`,
// different input is 409 `idempotency_conflict`). Create takes `repo` (an `mcp.repos` alias mapped to
// an exact allowlisted path) and `propose: true` (returns the route the plane would take); start
// takes `confirm: { assistantId?, compositionDigest? }` and refuses with 409 `route_changed` when the
// fresh route disagrees. Both answer `webLink` when `mcp.webOrigin` is configured. A credential
// without `commands.write` must use `repo` and `idempotencyKey` and may send no other knobs. Named
// credentials (`api-credential.<name>.json`) rotate on their own; rotating the main one leaves them.
// 2.15 (additive, qcq-01, docs/contracts/run-estimate-v1.md): `GET /api/tasks/:id/estimate` and
// `GET /api/estimates/accuracy` (`routing.read`). ADVISORY: a run estimate (runtime, model, effort,
// token ranges, duration, wait until start, approval wait, API spend vs API-equivalent vs subscription
// quota, confidence, evidence) and a scheduling recommendation over the workspace's `scheduling` hours.
// No dispatch, budget or schedule reads them. No earlier response changes; no new capability.
// 2.16 (additive, qcq-02, run-estimate v1 §Recorded): each run start stores the estimate as it stood
// then (migration 056 `run_estimates`, append-only, record-only). `GET /api/tasks/:id/estimates/recorded`
// serves them joined to each run's actual, and `GET /api/estimates/accuracy?source=recorded` scores
// them (default `source=replay` is unchanged). No dispatch reads the stored rows; no new capability.
// 2.17 (additive, MCP get_task follow-up to C2): `GET /api/tasks/:id` (`tasks.read`) also serves
// `stage` (task stage v1, as on the list), `pendingApprovals` (Harness approvals still `pending`
// plus live legacy runs whose newest event is `approval.requested`; a count, never the approval),
// `verification` (`{ sessionId, verificationRunId, runState, passed, checks: { passed, failed,
// skipped, blocked } }` for the latest verification run of the latest Harness session, or null) and
// `webLink` when `mcp.webOrigin` is configured. No earlier field changes; no new capability.
// 2.18 (additive, P1-5 effort cohorts): each run in `GET /api/tasks/:id` carries
// `modelIdentity.reportedEffort` (the effort the provider reported on `run.started`, or null) and
// `modelIdentity.reportedEffortSource` (`run.started` | `unknown`). In a routing decision's
// `modelRecommendation`, each candidate's `identity.effort` is the effort its own runs bind (or
// `unknown`), telemetry cohorts also carry `assistantId` and `effort`, and `effortPlan` records the
// effort the routing profile would choose per assistant (shadow: no adapter receives it). No
// earlier field changes; no new capability.
// 2.19 (additive, qcq-04a execution attempts): `GET /api/tasks/:id` and `GET /api/tasks/:id/wait`
// also serve `attempts`: the task's open execution attempts (`attemptId`, `kind`, `executionPath`,
// `slot`, `state`, `assistantId`, `dispatchId`, `sessionId`, `account`, `enteredAt`, `requirements`,
// `claims`). `resourceClaim` keeps its K4b value. Scheduler events gain `attempt.entered`,
// `attempt.dropped` and `attempt.settled`. No dispatch outcome changes; no new capability.
// 2.20 (additive, qcq-04b part 1, release at proven provider exit): each `attempts` entry also
// carries `providerUnit` (the attempt's cgroup scope, or null), `unitRegistered`, `stopRequestedAt`
// and `exitPending` (true once the attempt is stopping or ambiguous). Scheduler events gain
// `attempt.stopping` and `attempt.stop_unconfirmed`. `POST /api/attempts/:id/confirm-stopped`
// (capability `commands.write`) writes `operator_confirmed`, refused 409 `unit_populated` while the
// unit reads populated (the body offers `POST /api/attempts/:id/stop-unit`, which answers 409
// `stop_unavailable`, moving nothing, when no manager could be asked to stop it). A pool slot is now
// released at the attempt's exit proof, not at the task's terminal transition (packet 2.13 item 4).
// 2.21 (additive, cockpit-autopilot-view plane half, autopilot-state v1,
// docs/contracts/autopilot-state-v1.md): `GET /api/autopilot/state` (`tasks.read`), the versioned,
// redacted, schema-validated snapshot of the autopilot that Cockpit vendors SHA-pinned. It projects
// the readers behind `GET /api/autopilot`, which keeps its own shape. No new capability.
// 2.22 (additive, ver-01 revision-bound verification): `GET /api/tasks/:id` `verification` gains
// `evidence` { testedSha, source, freshness, staleReasons, verifier, basis }: the commit of the
// session's pre-verification checkpoint and whether later plane records (a checkpoint at another
// commit, an autopilot acceptance or publication at another commit) left it stale. Read-time only;
// no migration, no new capability. The MCP `get_task` output carries the same object.
// 2.23 (additive, ver-02 criterion ledger): a backlog acceptance command may carry `criterion`
// text, kept with the command's result in each acceptance run. `GET /api/autopilot/criteria?item=`
// (`tasks.read`) lists the SHAs the item's acceptance ran on with verified/failed/unverified
// counts; `&sha=` (a prefix of 7+ hex) lists each criterion's status at that SHA from the latest
// run there, with every run at that SHA as history. 404 no run at the SHA, 409 ambiguous prefix.
// 2.24 (additive, P1-5 follow-up, apply planned effort): `modelIdentity.
// reportedEffortSource` gains `applied`: with `models.selection.applyEffort: true` (default off) the
// Harness hands a Claude Code assistant the routing decision's planned effort as `--effort <level>`
// and records it as the run's effort with source `applied`. A provider's own `run.started` report
// replaces an applied value. Codex is never handed one. No migration, no new capability.
// 2.25 (additive, G3/G6 provenance evidence edges):
// `GET /api/tasks/:id/provenance` runs gain `verification` { verificationRunId, state, passed,
// testedSha, freshness, staleReasons }, `executionAttempt` { attemptId, kind, state, exitProof } and
// `usage` { inputTokens, outputTokens, cacheReadTokens, cacheReadShare }; the task gains `autopilot`
// { attemptId, acceptance[], publication } and `usage` totals with runsReporting/runsTotal. Every
// edge is a stored key, null when no record holds it; unreported tokens are null, never 0.
// Read-time only; no migration, no new capability.
// 2.26 (additive, qcq-04b part 2b): with account enforcement on, `POST /api/tasks/:id/start` can answer
// 202 `{ queued: true, reason: "resource_wait", account, limit, liveOwners, detail, assistantId, taskId,
// state: "WAITING_RESOURCE", startedAt }` (the account is full; a later grant launches the run), 409
// `account_requires_harness` (the start would run on the legacy path; the task moves to WAITING_INPUT) and
// 409 `scheduler_disabled` (the account is full and nothing could grant a queued start; the task stays
// CREATED). Enforcement is still refused at config load, so none of these is reachable yet.
// 2.27 (additive, G5 cited retro): `GET /api/autopilot/retro?since=<UTC date|timestamp>[&until=]`
// (`tasks.read`) lists the attempts created in the window and, from 3 attempts up, groups their
// non-pass outcomes (acceptance runs failed/blocked/cut/crashed, attempts failed/blocked/cancelled/
// conflict/external) by (source, state, stored reason), each outcome citing taskId/attemptId/runNo,
// with the largest group as `topReason`. Below 3 attempts it serves `sufficient: false` and no
// groups. Window at most 366 days. Read-time only; no migration, no new capability.
// 2.28 (additive, qcq-04b part 2c-1): with account enforcement on, `POST /api/tasks/:id/start` can answer
// 409 `launch_expired` `{ error, reason, taskId, state }` (a granted direct start did not reach the
// provider before its launch deadline, so its reservation was dropped and the task stays held in
// WAITING_INPUT `harness_error`; nothing ran). Enforcement is still refused at config load, so it is
// not reachable yet.
// 2.29 (additive, qcq-06 S1): `POST /api/tasks/:id/subtasks` (`commands.write` only) creates a task under a
// parent with the body `POST /api/tasks` takes, answers 201 with the task plus `parentTaskId`, and refuses
// 404 (unknown parent), 409 `invalid_state` (terminal parent), 409 `depth_exceeded` (the parent is itself a
// subtask), 409 `subtask_limit` (config `subtasks.maxChildren`, default 20), 400 `invalid_input` (mode other
// than single) and 400 `dependency_not_sibling` (a dependency wait may name only siblings). `GET /api/tasks/:id`
// gains `parentTaskId` (string or null) and `subtaskIds`, and drops the raw `parent_task_id` column it would
// otherwise leak; `GET /api/tasks?parentTaskId=` lists one parent's subtasks (row shape unchanged). The link is
// a record: nothing in dispatch, scheduling, budget, approval or Autopilot reads it. Migration 063.
// 2.30 (additive, qcq-06 S3): `GET /api/tasks/:id/estimate/breakdown` (`routing.read`) answers the advisory parent
// estimate, `parent-estimate/1`: one part per subtask (that child's `GET /api/tasks/:id/estimate` figure, unchanged)
// plus handoff, retry and verification overhead measured from ended tasks, with sums of quartiles, a serial
// duration and, when the children declare dependency waits, a critical path. A part with no evidence is null
// with a reason and a total that needs it is null; planning is `not-applicable` for operator-authored subtasks.
// Unknown task 404. A read: it writes no routing decision, dispatch, wait or estimate, and nothing in dispatch,
// scheduling, budget, approval or Autopilot reads it. New schema `contracts/run-estimate/v1/task-estimate-breakdown.schema.json`;
// the three existing schema files and `run-estimate/1` are unchanged. No migration.
// 2.31 (additive, qcq-05a): `POST /api/tasks/:id/start` accepts `deferToWindow: true` (`tasks.start`; a narrow
// credential cannot send it). With `scheduling.actOnRecommendation` on and a `run-in-window` recommendation, nothing
// starts: the task goes WAITING_RESOURCE on a time wait at the window start, bounded by `wait.window` (WindowBound),
// and the response is 202 `{ deferred: true, window }`. `run-now` starts as without the flag; any other
// recommendation is 409 `not_deferrable`. The flag off is 409 `act_on_recommendation_off`. A wake after the window
// closed re-plans (a new bound) or pauses WAITING_INPUT `window_replan`; the provider-entry commit refuses
// `recommendation_window_closed`. Event `window.replanned`. No migration (window_json exists since 058).
// 2.32 (additive, qcq-05b): the provider-entry commit of a start bounded by a recommended window rechecks, after the
// window: quota (`quota_exhausted`, re-park), pending approvals (`pending_approval`), a looser approval mode
// (`approval_loosened`), the confirmed assistant and composition digest (`route_changed`), a disabled assistant
// (`assistant_disabled`), the Composer spend cap (`composer_budget_exhausted`) and a workspace turned read-only
// (`workspace_read_only`); all but quota hold WAITING_INPUT `intervention_required`. R runs the same rechecks early.
// Event `window.refused` names the reason and the bound. The window-start dispatch routes the confirmed assistant.
// New `POST /api/tasks/:id/wait/window` (`tasks.start`, not narrow) bounds an existing active wait (event
// `wait.bounded`). With the composer on, `deferToWindow` and the new route answer 409 `composer_not_deferrable`.
// 2.34 (additive, personal-daily-driver-gateway): route preview, task cancellation and approval
// response have dedicated grants; existing `commands.write` remains a compatibility umbrella.
// 2.35 (additive): GET /api/provider-lab/status exposes the saved scheduled Provider Lab summary to `models.read`.
// 2.36 (additive): route and compose expose modelSelection, estimate exposes routing.modelSelection,
// and task detail adds requestedSource and shadowSuggestion to each run's modelIdentity.
// The readouts identify the selector and its source separately from K13's advisory suggestion.
// 2.37 (additive): GET /api/tasks/:id/events accepts since-seq, a JSON object mapping run IDs to
// the last delivered sequence. Returns newer rows for those runs and all rows for unlisted runs.
// 2.38 (additive): composed previews expose maxRuntimeMs, the effective per-run wall-clock limit.
// 2.39 (additive): GET /api/decisions/read-only-pass (decisions.read) counts read-only pass shadow
// verdicts; GET /api/decisions/read-only-pass/review (events.read) lists them with the persisted command.
// 2.40 (additive): POST /api/operator/preview (tasks.read) answers the Operator's read-only shadow plan for
// one goal `{ goal }`: decomposition, effort hints and a single/split/none recommendation with `executes: false`.
// It creates nothing and calls no provider. Without a live evidence source no phase has a proposal.
// 2.41 (additive): GET /api/workspace adds `execution: { agentUser: boolean }`, true when the workspace
// configures `execution.agentUser`, so a client knows a create may send `runAs: "agent"`. Absent on the
// public listener's projection, like every other field but `workspace` and `repoAllowlist`.
// 2.42 (additive, conversation-v1, migration 066): POST /api/tasks accepts `conversationId` (any mission of a
// thread; answered as the thread's root id) and stores a redacted digest of the earlier missions on the new
// task. GET /api/conversations and GET /api/conversations/:id (tasks.read) read threads. GET /api/tasks/:id
// adds `conversationId` and `conversationDigest`. A follow-up routes with prefer-same on the thread's last
// assistant; the routing explanation adds `conversationContinuation`. Not on the public listener.
// 2.43 (additive, migration 067): schedule occurrences may carry the outcome `skipped-cap` when the
// optional `schedules.maxFiresPerDay` is reached for the day (all `user` schedules together). No task is
// created for such an occurrence. Without the config key nothing changes.
// 2.44 (additive, C1 diff audit): GET /api/tasks/:id/diff-audit (tasks.read) answers deterministic facts about
// a mission's diff from its base to its latest checkpoint commit (`TaskDiffAudit`): changed files with status,
// modes and counts, and flags naming a file and a rule (test file changed, skip marker added, instruction or
// policy file, mode change, not named in the final summary, outside the declared files). Flags are information
// only. 409 `workspace_refused` when the workspace authority rejects the task's paths. Not on the public listener.
// 2.45 (additive, task-status-v1): GET /api/tasks rows and GET /api/tasks/:id add `status`
// `{ text, verb, object?, until?, tool?, since? }`, one plane-worded sentence of what the task is doing now or
// waits on (core `deriveStatus`, docs/contracts/task-status-v1.md). `text` carries no clock time; `until` and
// `since` are ISO. Redacted like event summaries. Not on the public listener, not in MCP `get_task`.
// 2.46 (additive, model split slice 2b): POST /api/operator/preview scores each part (and the whole request)
// with K13 in shadow. `modelStatus` adds `ranked` (proposal set: assistantId, model, effort) and
// `no-clear-winner` (the leader's lead is under CLEAR_WINNER_MARGIN, proposal null). `evidenceAsOf` is the
// newest prior observation behind a ranked proposal. A leader whose evidence covers under half of the part's
// weight (MIN_RANKED_COVERAGE) stays `no-evidence`. Nothing is persisted and no task is read.
// 2.47 (additive, model split slice 5b): GET /api/tasks/:id/plan (tasks.read) is the Operator's plan for one task:
// `parts` (the preview's phases plus `profile`), `planDigest`, `blockedBy` and `subtaskIds`. POST on the same path
// (commands.write, body `{ planDigest }` only) creates those parts as subtasks in one transaction and starts none;
// 409 `plan_changed` | `parent_started` | `parent_is_subtask` | `already_split` | `not_splittable` creates nothing and
// carries the current plan. A `ranked` part is pinned to the approved assistant and model; the rest are routed at start.
// 2.48 (additive, migration 073, review-report/1): POST /api/tasks/:id/reviews (commands.write, body
// `{ assistantId?, criteria? }`) starts a read-only review of the task's latest checkpoint commit by an assistant
// of another model vendor, as an ordinary task; 201, or 202 when it waits for an account. GET on the same path
// (tasks.read) serves `TaskReviews`: each report, and the plane's verdict `pending` | `pass` | `changes_requested` |
// `incomplete` | `invalid`. `pass` needs no blocking finding, every criterion met and the plane's checks passed at
// the reviewed commit; the reviewer's score is never read. A refusal carries `reason` and creates nothing. Without
// `assistantId` a review that would not be independent is refused (`no_independent_reviewer`). The capability
// manifest adds the optional `harness.reviewIsolation`. Not on the public listener.
// 2.49 (additive, migration 074): POST /api/tasks/:id/reviews/:reviewId/fix (commands.write, body `{ assistantId? }`)
// starts an ordinary task at the reviewed commit, asked to fix the review's blocking and major findings, by default
// with the assistant that did the work; 201 or 202 with `fixTaskId`. A refusal carries `reason` and creates nothing.
// A review of that task covers the whole change since the first base, adds each earlier blocking finding as a
// criterion, and is independent only of everyone who worked anywhere in the chain. `TaskReview` adds `fix` and
// `canFix`; `TaskReviews` adds `fixOf`. Not on the public listener.
// 2.50 (no migration): `GET /api/tasks/:id/plan` lists the review of the parts' own work as `review`
// (`{ goal, after, status, reviewers }`, or null) instead of in `parts`. An approval creates exactly `parts`.
// 2.51 (migration 075): `GET /api/models` adds `priceProposals`: prices read from the provider's own page that differ
// from the catalog, are missing in it or are about to expire. `POST /api/models/prices/approve` (`commands.write`)
// with `{ proposals: [digest] }` enters exactly those, all or none; 409 with the current list when one has changed.
// 2.52 (additive, migration 076): POST /api/tasks/:id/review-loop (commands.write, body `{ maxRounds?, maxTokens? }`)
// is one approval to review a task, fix what the review found and review the fix, until the verdict is `pass` or a
// limit is met; 201 with a `ReviewLoop`. At most 3 reviews. It may be asked for before the task has ended. Refusals
// carry `reason`, among them `loop_running`, `already_passed` and `no_plane_checks`. POST /api/tasks/:id/review-loop/stop starts nothing
// more and leaves the current run alone; 409 `no_loop`. `TaskReviews` adds `loop`. Not on the public listener.
// 2.53 (additive, no migration): `GET /api/tasks/:id/plan` adds `team`: `tier` `solo` | `pair` with `because`, who could
// review, and whether a review loop may be asked for or exists (`loop`). POST takes `reviewLoop: true`, which also
// starts the loop of 2.52 on the last part it creates; a loop that is refused creates none of the parts.
// 2.54 (additive, no migration): `GET /api/workspace` adds `routing.appliesEffort`: whether a start hands the
// routing decision's planned effort to a Claude Code agent (`models.selection.applyEffort` with the Harness on).
// False: the agent uses its own default, so a client must not show the planned level as what will run.
// 2.54 (additive, no migration): with `composer.requireRevision` on, a review runs under its own fixed read-only profile, which
// stands in for a composed one (composition attempt `skipped`, reason `review_profile`), and a fix is composed like any start.
// Reviews, fixes, loops and the plan no longer answer `composer_revision_required`. A fix that cannot be composed is 409
// with the composer's `reason`.
// 2.55 (additive, no migration): cancelling a task that was split also cancels its parts that never ran and stops the
// review loop on any part (reason `person`). POST /api/tasks/:id/cancel adds `stillRunning`: the ids of the parts, reviews
// and fixes that had already started and are left to end by themselves; empty for any other task.
// 2.56 (additive, no migration): a candidate's `identity.effort.basis` may be `planned-effort`. While a start hands Claude
// Code its planned effort (`routing.appliesEffort`), each task or plan part is compared at its own planned level, whatever
// levels the model's recent runs used. No `observation` comes with it.
// On a declared subscription the cost prior is the provider's API list price; its `raw.metric` says it is an estimate, not a charge.
// 2.57 (additive, no migration): POST /api/tasks/preview (`tasks.create`) takes a create's body and answers
// `{ draftId, explanation, composition, estimate, plan }` for a mission that does not exist: nothing is stored and no
// provider is called. `on` asks for another assistant. POST /api/tasks takes that `draftId` as the new mission's id, so the
// digests of the preview still hold for its start and its plan; 409 `draft_used` once it has been created.
// Not on the public listener.
// 2.58 (additive, no migration): a plan's part without a proposal carries `expected: { assistantId, model } | null`, what it
// would run on as things stand. A forecast: it is not in `planDigest`, and an approval still creates the part unpinned.
// 2.59 (additive, no migration): any authenticated write may carry an `Idempotency-Key` header. The same key again within
// five minutes, on the same route with the same body and credential, gets the first answer (`Idempotent-Replayed: true`) and
// does nothing; 409 `idempotency_conflict` with another body, 409 `idempotency_unknown` when the answer cannot be repeated.
// 2.60 (additive, no migration): the code and tests parts of an approved plan carry `expectsChanges` in their intent. When
// such a part completes with the files it started from, the part that waits on it is not started: it moves to WAITING_INPUT
// with the new pause kind `dependency_unchanged`, and its owner may start it anyway with an ordinary wait or cancel it.
// 2.61 (additive, migration 077): POST /api/tasks/:id/input `kind: "approval"` with `approved: true` also takes `answers`, the
// reply to an agent's question (`AskUserQuestion`): one string per question, in order. 409 when the request is no such
// question or the count differs; 400 when an answer looks like a secret, and nothing is stored. It also takes
// `remember: true`: the same action is then approved without asking until this session ends. A session's approval says what
// that would cover (`rememberable`: `command` = the exact same command, `edits` = file edits inside the worktree, null = it
// can only be answered once) and whether it holds now (`remembered`). `kind: "approval.forget"` with the `requestId` takes it
// back. A call that hits a tool-gate floor always asks. Session approvals also carry `answers`. Harness sessions only.
// 2.62 (additive, no migration): small, low-risk work that nobody pinned runs on a lighter model of the chosen assistant (Claude
// Code: `sonnet`). The routing explanation says so in `taskSize` (`task-size-v1`: small or not, and the rule), and a model's
// `source` may be `task-size` in every readout and in `runs.model_requested_source`. A plan part's `expected` may carry
// `because: "task-size"`. Off with `models.smallTaskRule: false`.
// 2.63 (additive, no migration): the planned effort follows the task's size, not its verb (`effort-choice-v2`). `taskSize` is
// `task-size-v2` and also carries `size` (`small`, `normal`, `hard`); work that failed the checks, filled its context or came
// back from a review moves up one size. A plan part's `expected` may carry `effort`, when the assistant's own table differs.
// Rows per assistant: `models.taskSizes`.
// 2.64 (additive, no migration): Codex has a size table too. It changes nothing until the assistant offers the models the
// table names (`options.models`). `taskSize` may carry `effort`, the level that belongs to its `selector`; it reaches the run
// only with that model, and only when the manifest declares the new `harness.modelEffort` (the Codex SDK path).
// 2.65 (additive, no migration): a review runs on the model and effort of its assistant's size table: the `hard` row for hard or
// high-stakes work, `normal` for the rest (`taskSize.rule` may be `review`). A review's `requested` also carries `model` and
// `effort`: what the plane asked its last run for, null when it asked for nothing. `observed` stays provider evidence.
// 2.66 (additive, no migration): `GET /api/schedules/runs?timezone=<IANA zone>` (schedules.read) answers seven calendar days
// from today in that zone: for each schedule the instants still planned, from the same rule that fires them, and the
// recorded occurrences, plus each schedule's last seven. At most 96 a day of one schedule, then `more`. Stores nothing.
// 2.67 (additive, no migration): `taskSize.notCounted: "checks-could-not-run"` says that required checks of earlier work were
// blocked or skipped and did not move the size. High-risk work is no longer `hard` by itself (`task-size-v4`); its review is.
// 2.68 (additive, no migration): the routing explanation may carry `taskClear` (`task-clear-v1`): whether the task is clear, each
// of its six signals with the rule that read it, and the model a clear rule would have asked for. A shadow: it changes no choice.
// 2.69 (additive, no migration): `GET /api/models` also answers `sizeTables`: for each table that names a model by task size, the
// date of its last check, and for each row why it needs a new one (`recheck`) and what the stored records do not show
// (`unknown`). It reads stored records only and changes no choice.
// 2.70 (additive, no migration): with `models.clearTaskRule` on (off by default), `taskClear.choice` is the model a clear task
// runs on: Sonnet first, or Opus after the plane's checks failed, and `taskClear.held` says why the rule left a clear task alone.
// A model's `source` may be `task-clear` in every readout and in `runs.model_requested_source`. `GET /api/models` answers
// `clearTasks`: whether the rule is on, its first ten missions, and whether it stopped by itself. A task that waits for that Opus try answers `handoffFromWait`, and takes
// `POST /api/tasks/:id/handoff`, which any other scheduler wait refuses.
// 2.71 (additive, migration 079): `GET /api/installed-agents/available` (`registry.read`) lists the apps Cockpit holds and has not
// installed, or holds in a newer version. `POST /api/installed-agents/:id/install` and `/approve` (`commands.write`, body
// `{ packageDigest }`) approve that one version for missions, `install` after Cockpit installed it; 409 when the app changed since it
// was read. An app card also answers `packageDigest`. The approval counts beside `composer.assets.allowlist` and needs no restart.
// 2.72 (additive, no migration): `GET /api/cockpit/health` (`registry.read`) answers what Cockpit says about its own parts: its
// jobs, the search for new tools, that search's sources, the memory check and the usage import. Known words, numbers and times
// only, null for a part that could not be read, and 502 when Cockpit answers nothing.
// 2.73 (additive, no migration): `GET /api/cockpit/memory` (`memory.read`) answers the notes Cockpit keeps (name, description,
// links, place on the map, what to tidy; never a note's text or path) and the memory proposals that wait there for a person.
// 2.74 (additive, no migration): `GET /api/cockpit/usage` (`telemetry.read`) answers, for each of the last 14 days, the missions that
// ran and the Claude Code sessions Cockpit saw outside the plane, with the tools used most and what slowed the sessions down.
// 2.75 (additive, no migration): `GET /api/cockpit/finds` (`registry.read`) lists the tools Cockpit's search found and nobody
// decided on, and `GET /api/cockpit/finds/:id` says in short plain words what one is, why it may fit and what to look out for.
// 2.76 (additive, no migration): `GET /api/cockpit/instructions` (`registry.read`) lists the parts of the shared instructions and,
// for each place, the file every agent reads them from and whether it is up to date.
// 2.77 (additive, no migration): `GET /api/cockpit/tools` (`registry.read`) says which tools can be turned off, on or removed, and
// what waits in Cockpit's trash. `POST /api/cockpit/tools/:id/(enable|disable|remove)`, by the digest that was shown, and
// `POST /api/cockpit/trash/:id/restore` do it (`commands.write`). All answer 503 until `registry.cockpit.manageTokenPath` is set.
// 2.78 (additive, no migration): `GET /api/pull-requests/waiting` (`tasks.read`) lists the ready pull requests that wait for itay's
// click on GitHub, with the merge rule's own reasons, and `GET /api/pull-requests/:repo/:number/:head/picture.png` serves a card's
// picture. Read only. `configured: false` until `pullRequests.tokenFile` is set.
// 2.79 (additive, migration 080): a mission's place in the list, kept by the plane. `GET /api/mission-places` (`tasks.read`),
// `PUT /api/mission-places/:id`, `PUT /api/mission-places` (done or not, for many) and `POST /api/mission-places/import` (the new `tasks.arrange`, implied by `commands.write`).
// `GET /api/tasks` rows gain `place` and `need`. `PUT /api/pull-requests/:repo/:number/later` puts a waiting pull request off the same way. It never changes a mission, its state, its budget or whether it runs.
// 2.80 (additive, no migration): `GET /api/version` (`tasks.read`) says which version runs on this plane, when it was installed and
// what the automatic update does next. Read only, from the plane's own checkout and the files of `setup/aos-deploy`.
// 2.81 (additive, migration 081): the owner's decision on a finished result whose checks did not pass. `POST /api/tasks/:id/result/accept`
// (`{ runId }`) completes the mission and keeps that it was taken with failed checks; `POST /api/tasks/:id/result/fix` (`{ runId, note }`) continues
// the same work with what to fix (`commands.write`, and only for the pause `verification_failed`). `GET /api/tasks/:id` gains `resultDecisions`, and
// for a credential with `approvals.read` `approvalAnswers`: how each thing the agent asked for was answered.
// 2.82 (additive, migration 082): following a mission until its pull request is merged, off until a person turns it on.
// `GET /api/tasks/:id/follow` (`tasks.read`), `POST /api/tasks/:id/follow` and `POST /api/tasks/:id/follow/stop` (`commands.write`).
// When the mission ended and its own checks passed, the plane pushes `os/mission-<id>` and opens a draft pull request. It never merges.
// 2.83 (additive, migration 083): `follow` says what GitHub says about that pull request: `failed` names the checks that failed at the
// pushed commit, and the reasons `ready`, `checks_failed` and `no_github_checks`. Read only, with the token of the waiting pull requests.
// 2.84 (additive, migration 084): with `decisions.sites.task-classifier.mode: applied` (off by default) a judge that reads the meaning
// of a request sets its size. `taskSize.rule` is then `judged`, or `judged-high-stakes` when a small task was held at normal.
// 2.85 (additive, migration 085): a followed mission's failed checks are fixed, at most three times and within what the mission may
// spend. A try is a new mission in the same chat, by the same agent, from the commit that was pushed; its `follow` read answers with
// the mission it belongs to. `follow` gains `tries` and `fix`, and the reasons `fix_failed`, `fix_changed_nothing`, `tries_used`, `budget_used`.
// 2.86 (additive, no migration): with `models.clearTaskRule: with-checks` (off by default) a normal task that is not clear starts on
// the lighter model too, when the project's checks will judge it. `taskClear.choice.basis` is then `project-checks`, and
// `clearTasks.withChecks` in `GET /api/models` counts those missions and says whether they stopped by themselves.
// 2.87 (additive, no migration): a followed mission's draft is marked ready once all its checks passed, and never merged. A row of
// `GET /api/tasks` carries `follow` while its pull request waits for the owner, and `need` names that too. The reason `still_draft`.
// 2.88 (additive, no migration): when two agents did the same mission, `runs[].outcome` in `GET /api/tasks/:id` says which result was
// kept (`winner`) and which was not (`rejected`); it is null for every other run. `verification` and the digest a follow-up carries
// are then of the kept run, not of the one that started last.
// 2.89 (no migration): preview and create accept requiredAppId. Routing history includes id and
// run details expose routingDecisionId. Optional composition cannot downgrade an approval or a required profile.
// Task detail flags a held start with retryStart. An empty full-access /start retries its saved choices.
// 2.90 (additive, no migration): a tool is updated, and a skill that Cockpit's search found is installed. POST /api/cockpit/tools/:id/look
// and /finds/:id/look have Cockpit read it where it is published and check it, POST /api/cockpit/looks/:id/install installs what was
// checked, and POST /api/cockpit/finds/:id/dismiss takes a find off the list. A tool of GET /api/cockpit/tools may carry `source` and `newer`.
export const CONTROL_PLANE_API_VERSION = "2.90";
export const NORMALIZED_EVENT_VERSION = "1.0";

export const OBSERVABILITY_CAPABILITIES = [
  "tasks.read",
  "events.read",
  "events.stream",
  "routing.read",
  "sessions.read",
  "verification.read",
  "approvals.read",
  "schedules.read",
  // K7 (M12): model identity + catalog reads.
  "models.read",
  // K9 (M14): context observation reads (`GET /api/tasks/:id/context`).
  "context.read",
  // K18 (M16): decision-record reads (`GET /api/decisions`).
  "decisions.read",
  // M4: cached Cockpit registry snapshot reads.
  "registry.read",
  // M6 S3: the asset usage feed (M10).
  "telemetry.read",
  // O6 S1: the memory proposal feed (memory v1).
  "memory.read",
] as const;

// Observability capabilities the web UI does not use. `open` requests them when
// the credential holds them and never refuses a credential that lacks them, so a
// credential minted before they existed still opens the UI.
export const BROWSER_OPTIONAL_CAPABILITIES = ["telemetry.read", "memory.read"] as const;

export const COMMAND_CAPABILITIES = ["commands.write"] as const;

// 2.14 (mcp-api-grants): narrow task commands. `commands.write` implies each of them (see
// `capabilityGranted`), so they are only ever listed on a credential that lacks `commands.write`.
export const TASK_COMMAND_CAPABILITIES = ["tasks.create", "tasks.start"] as const;
export type TaskCommandCapability = (typeof TASK_COMMAND_CAPABILITIES)[number];

// Narrow writes for authenticated browser gateways. Existing `commands.write` credentials imply
// these grants for compatibility; a gateway can instead carry only the operations it exposes.
export const TASK_ROUTE_CAPABILITIES = ["tasks.route"] as const;
export const TASK_CANCEL_CAPABILITIES = ["tasks.cancel"] as const;
export const APPROVAL_COMMAND_CAPABILITIES = ["approvals.respond"] as const;
// 2.79: where a mission sits in the list (pin, done, seen, later). It cannot create, start, stop, answer or read a mission.
export const TASK_ARRANGE_CAPABILITIES = ["tasks.arrange"] as const;
export const DAILY_DRIVER_WRITE_CAPABILITIES = [...TASK_COMMAND_CAPABILITIES, ...TASK_ROUTE_CAPABILITIES, ...TASK_CANCEL_CAPABILITIES, ...APPROVAL_COMMAND_CAPABILITIES, ...TASK_ARRANGE_CAPABILITIES] as const;
export type DailyDriverWriteCapability = (typeof DAILY_DRIVER_WRITE_CAPABILITIES)[number];

/** Where the owner put a mission in the list (2.79). An absent field is not set; no fields = the mission has no place of its own. */
export interface MissionPlace {
  /** The newest pin is listed first. */
  pinnedAt?: string;
  doneAt?: string;
  /** The mission's own `updatedAt` when it was last opened on any device. */
  seenAt?: string;
  /** Put off until this time. It is absent again once the time came or the mission needed something new. */
  laterUntil?: string;
  /** When it came back by itself, until it is opened, marked done or put off again. */
  backAt?: string;
}
/** Only the fields that change. `need` is the `need` of the task row the owner looked at; a newer one is refused (`need_changed`). */
export interface MissionPlacePatch { pinned?: boolean; done?: boolean; seenAt?: string; laterUntil?: string | null; need?: string | null }
/** `PUT /api/mission-places`: mark many done, or take that back. What still runs or needs an answer is in `refused` and stays as it was. */
export interface MissionPlacesDone { ids: string[]; done: boolean }
export interface MissionPlacesDoneResult { places: Record<string, MissionPlace>; refused: string[] }
/** What one browser kept: ids oldest first, and `seen` from mission id to its `updatedAt`. Joined, never removing. */
export interface MissionPlaceImport { pinned: string[]; done: string[]; seen: Record<string, string> }
export interface MissionPlaceImportResult { joined: number; skipped: number }

/** What the owner decided about a finished result whose checks did not pass (2.81). */
export interface ResultDecision {
  runId: string;
  kind: "accepted" | "fix";
  /** What to fix, in the owner's words. */
  note?: string;
  /** How the required checks stood then: one failed, or they could not run. */
  checks: "failed" | "blocked";
  at: string;
}
/** How one request of the agent was answered (2.81). `by`: `user` is the owner; anything else is a standing rule. */
export interface ApprovalAnswerRecord {
  requestId: string;
  answer: "approved" | "denied" | "not-answered" | "waiting";
  by?: string;
  at?: string;
  /** The replies to an agent's question, one string per question. */
  replies?: string[];
  /** "Always" was chosen for that run. */
  always?: boolean;
}

/** One merge into main: its pull request, and that pull request's title. */
export interface VersionChange { pullRequest: number | null; title: string }
/**
 * What the automatic update does now. `current`: nothing newer. `coming`: it installs by itself. `installing`: it is being switched or
 * watched. `needs-you`: it was left to itay. `failed`: the newest try did not go live. `off`: itay turned it off.
 */
export type VersionUpdateState = "current" | "coming" | "installing" | "needs-you" | "failed" | "off";
export interface VersionUpdates {
  state: VersionUpdateState;
  /** The newest look at main, and whether looks that should have happened did not. */
  checkedAt: string | null;
  late: boolean;
  /** The number main has now; the same as the installed one when nothing is newer. Null when it cannot be told. */
  number: number | null;
  /** What main has and this plane does not, newest first, and how many more there are. */
  changes: VersionChange[];
  more: number;
  /** `coming`: not before this time. Null when the run has not said yet. */
  notBefore: string | null;
  /** `needs-you`: the deploy tool's own short words, such as `deps`, `host` or `disk`. */
  reasons: string[];
  /** `failed`: when, and whether it had gone live and was taken back. */
  failedAt: string | null;
  wentBack: boolean;
  /** No update installs by itself until itay allows it again: he said so, or a release was taken back. */
  paused: boolean;
}
/** `GET /api/version` (2.80). */
export interface InstalledVersion {
  /** How many merges main had at the commit that runs, so each merge adds one. Null without the full history. */
  number: number | null;
  commit: string | null;
  installedAt: string | null;
  /** `record`: the deploy tool wrote it down. `build`: it did not, so this is when the release was built. */
  timeFrom: "record" | "build" | null;
  /** The newest merge in it. */
  newest: VersionChange | null;
  /** Null where no automatic update is set up. */
  updates: VersionUpdates | null;
}

/**
 * Why a followed mission waits for the owner (2.82). `unsure`: a pull request was asked for and GitHub's answer was lost;
 * it is never asked for again, only looked for. `ready`: every check on GitHub passed.
 */
export type MissionFollowReason =
  | "mission_failed" | "own_checks_failed" | "not_checked" | "no_changes" | "workflow_files" | "other_start" | "not_set_up"
  | "branch_moved" | "push_failed" | "other_pull_request" | "github_refused" | "unsure"
  | "ready" | "checks_failed" | "no_github_checks"
  | "still_draft"
  | "fix_failed" | "fix_changed_nothing" | "tries_used" | "budget_used";
/** On a row of the mission list (2.87), only while the followed mission waits for the owner. */
export interface MissionFollowTurn { reason: MissionFollowReason; tries?: number; pullRequest?: { repo: string; number: number; url: string } }
/** One mission on its way to a merge (2.82). `waiting`: the mission itself has not ended yet. `opening`: the push and the draft are on their way. */
export interface MissionFollow {
  state: "waiting" | "opening" | "checks" | "fixing" | "your-turn" | "merged" | "closed" | "stopped";
  /** Only with `your-turn`. */
  reason?: MissionFollowReason;
  pullRequest?: { repo: string; number: number; url: string };
  /** 2.83: the checks on GitHub that failed at the commit that is there now. The names are text from GitHub. */
  failed?: Array<{ name: string; url: string }>;
  /** 2.85: how many tries to fix the checks were made, of at most three. Absent when none was. */
  tries?: number;
  /** 2.85: with `fixing`, the mission that fixes, and whether it stands still until a person answers it. */
  fix?: { taskId: string; waits: boolean };
  startedAt: string;
  updatedAt: string;
}
export interface MissionFollowView {
  canFollow: boolean;
  /** Why it cannot be followed: no repository, the server is not set up for that repository, or the mission is not work of its own. */
  why?: "no_repository" | "not_set_up" | "autopilot" | "review";
  /** Whether whoever reads this may turn it on and off. */
  canChange: boolean;
  /** Null: nobody turned it on. */
  follow: MissionFollow | null;
}

/** The credential the MCP service holds (docs/adr/mcp-connector.md D-C): read, create, start. Nothing else. */
export const MCP_CREDENTIAL_CAPABILITIES = ["tasks.read", ...TASK_COMMAND_CAPABILITIES] as const;

/** True when `held` grants `required`. `commands.write` implies every narrow daily-driver write. */
export function capabilityGranted(held: readonly string[], required: string): boolean {
  if (held.includes(required)) return true;
  return (DAILY_DRIVER_WRITE_CAPABILITIES as readonly string[]).includes(required) && held.includes("commands.write");
}

// M1: `usage.write` is its own set so an importer (Cockpit M11) can post usage
// without driving tasks, and so a browser session (which requests only
// observability + command capabilities) never carries it.
export const INGEST_CAPABILITIES = ["usage.write"] as const;

// P0-A2 (auto-copilot plan §C.0): starting, releasing and resolving the autopilot
// needs this capability. It is never in the credential file and never in a
// browser session: only the operator secret, whose hash alone is on the box,
// carries it. Stopping stays on `commands.write`.
export const AUTOPILOT_OPERATE_CAPABILITY = "autopilot.operate" as const;

export type ObservabilityCapability = (typeof OBSERVABILITY_CAPABILITIES)[number];
