# External agent ideas checked against the repo (PROPOSED)

Status: **PROPOSED, plan only (2026-12-16).** Nothing here is built. Written in a cloud container
from `main` at `603965b` and the project notes. No OCI host was read; anything about the live box
is marked **unverified**.

Input: an ideas doc written without repository access ("Agentic OS: improvement ideas from external
sources", 2026-12-16), with 12 ranked ideas taken from open-source agent projects and guides. This
document checks each idea against the code and the plans already in flight, then proposes tasks and
an order for itay to approve.

## 0. Summary

- **Most of the top three ideas already exist in the plane.** What is missing is smaller than the
  ideas doc assumed.
  - **Real quota (idea 1).** Claude quota is already read two ways: the run stream's
    `rate_limit_event` and the opt-in K3 idle probe of the Claude OAuth usage endpoint. The K3
    probe is **off by default** (`scheduler.quotaProbe: false`). Codex has no quota reading at all,
    so its chip says "quota unknown". The real gap is Codex.
  - **Auto-resume at reset (idea 2).** This exists. A quota hit checkpoints, cools the agent down
    and either fails over or parks on a quota wait that wakes at the reset time (K1/K2/K3). Autopilot
    tasks already resume **on the same agent** (`parkSameAssistant`). What owner tasks lack is a way
    to say "wait for this agent, don't switch".
  - **Phone approvals (idea 3).** This exists end to end. A Claude permission request becomes an
    `approval.requested` event, the task shows as needs-you, the notifier pushes to ntfy with a
    link, and itay approves once in the private Web link (Tailscale Serve plus Google OIDC). The
    gaps are a link that opens the approval itself, and the run clock that keeps ticking while an
    approval waits (already decided, not built).
- **Two ideas belong to the other project.** Blind comparison with a personal ranking (7) and the
  Harbor eval suite (12) are router and Provider Lab work, and Provider Lab and Intelligent
  Operator V2 moved to a separate project on 2026-12-13.
- **One idea is rejected as written.** Approve and Deny buttons inside an ntfy notification would
  put a credential that can approve in a third-party message. Section 4 gives the security model.
- **Six small tasks can start now** without touching the files of chat Phase 1 or the PWA thread.
  Four more wait for chat Phase 1 (API 2.42) to merge.

Verdict for this document: **SKIP** (docs only, no runtime surface).

## 1. Idea by idea

| # | Idea | What exists on `main` | Gap | Overlap | Recommendation |
| --- | --- | --- | --- | --- | --- |
| 1 | Real quota from the CLIs | Claude: `rate_limit_event` mapped to `usage.updated` / `limit.*` (`packages/adapters/src/claude.ts`, `reportsLimits: true`); K3 idle probe of the Claude OAuth usage endpoint (`apps/api/src/modules/quota-probe.ts`), off by default. Codex: `reportsLimits: false`; K3 returns `unsupported` because `account/rateLimits/read` was never checked against a running app-server. | Codex quota; the Agents chip says "This runtime reports no quota probe" even when a probe exists but is switched off. | None with chat or PWA. | **Build** A1 (Codex) and A2 (chip honesty). Turning the Claude probe on is a box config step for itay. Statusline ingestion: defer (it reads interactive sessions only, and the plane already gets the same numbers from the SDK). |
| 2 | Auto-resume on the same agent at reset | `failoverTask` → checkpoint → cooldown with `resetsAt` → failover, or `parkQuota` (quota wait, revalidated at wake), bounded by `scheduler.maxAutoWakes` (3). Autopilot: `parkSameAssistant` waits for the same agent's cooldown and relaunches from the checkpoint. | Owner tasks on the plane lane switch agents rather than wait. Whether a leading `@mention` (override) parks or refuses at failover is not covered by a test. The notifier repeats `limit-paused` pushes (open follow-up in the log). | Chat Phase 5 already plans the "resumes at 14:05" card; Phase 1 adds sticky `preferSame` per thread. | **Test first** (A5), then a per-task "wait for this agent" choice only if the test shows a gap (B3, after Phase 1). Do not build a second resume path. |
| 3 | Approve permission requests from the phone | `canUseTool` → `approval.requested` → stage `awaiting-approval` → notifier ntfy push (task ID, rule, `/#/missions/<id>` link) → private Web link with OIDC owner login, approve once (B1, PR #237). | The link opens the mission, not the approval. Approval waits count against the per-run limit (two real runs were cancelled this way on 2026-12-12; fix decided, not built). | PWA thread (Web Push would be its job). | **Build** A3 (deep link) and A4 (pause run clock). **Reject** action buttons that approve from the notification. Section 4. |
| 4 | Live event stream through hooks | Plane runs use the Claude Agent SDK stream, which already yields `tool.started` / `tool.completed` / `file.changed` per task over SSE. Hooks add nothing for plane runs. | Processes rows show no "doing now" line. Opening one SSE per row would break the remote read budget fixed in #501. | Processes view is not touched by Phase 1 or the PWA. | **Build** B1 after Phase 1: a redacted `lastActivity` on the task list read (one additive field), not per-row streams. Subagent tree: defer. |
| 5 | Diff review with comments back to the agent | Checkpoints carry `gitRef` and `diffStat` only. No diff route. | A guarded diff read, a viewer, and delivery of comments as a follow-up. | Delivery is chat Phase 1 (finished mission → new mission in the thread) and Phase 2 (live input). | **Build** B4 after Phase 1. |
| 6 | Chain tasks (B starts when A ends) | K4 dependency waits (`kind: 'dependency'`, cycle check, `onDependencyFailure`) in `scheduler.ts`; CLI shows them; the old Orbital Inspector has "After dependency". | Missions has no "then run" affordance. Auto-PR exists only for Autopilot publications. | Missions composer files are Phase 1's. | **Build** B2 after Phase 1, web only. Auto-PR for owner tasks is a separate decision. |
| 7 | Blind comparison and personal ranking | Parallel compare/race and `comparison/resolve`; K13 shadow model selection; Provider Lab. | Blind mode and a preference ledger. | Router and Provider Lab = other project. | **Hand to the IO V2 / Provider Lab project.** |
| 8 | Adapters over official protocols (ACP, Codex app-server) | Codex app-server is already an opt-in execution owner (`codex-app-server-runtime.ts`) used for session input; it maps turns, items and `thread/tokenUsage/updated`. Approval requests fail closed. ACP: nothing. | App-server approval round-trip would let Codex honour `prompt-on-escalation` (the 2026-12-11 finding that blocks Codex for interactive tasks). ACP is a rewrite of the adapter contract. | Codex on the agent lane waits on itay's OpenAI-terms check (D6). | **Decision for itay** (D3). Spike the app-server approval slice only after D6. Defer ACP. |
| 9 | Durable session log and wake after a crash | K1 durable dispatch, append-only events, checkpoints, restart route, G3 kill -9 drill plus F1 fix (#408; live drill still TEST ONLY). | The 2026-12-15 crash was a config file the plane refused at boot. The deploy design notes that a missing or bad config key cannot be detected from paths. | Deploy pipeline phase 0 (waits on itay's go). | **Build** A6: a config check the operator and the deploy pipeline run before a restart. The journal rewrite itself is not needed. |
| 10 | Separate checking agent with a success contract | Verification coordinator, criterion ledger (G2, #302), Jev judges. Factory plan item G4 "review subtask" was unblocked by qcq-06 S1 (#313) and never built. | G4 itself. | qcq-06 subtasks. | **Build** B5 = G4. Cross-agent review (Codex checks Claude) waits on D6. |
| 11 | OpenTelemetry GenAI traces | vNext plan: `TelemetrySink` is an optional plugin; external trace backends are never canonical. | Everything. Goals and tool arguments would leave the plane. | None. | **Defer.** If wanted: self-hosted, loopback, redacted, opt-in. |
| 12 | Personal eval suite with Harbor | K20 replay, eval plan, runtime conformance. | Docker and paid runs on a 1-CPU box. | Provider Lab = other project. | **Hand to the other project.** |

Unranked extras from the ideas doc: per-task worktrees already exist (`apps/api/src/repo/`), Letta
sleep-time memory overlaps O6 memory proposals (shipped), an MCP registry catalogue would be
Cockpit's registry, and the "conductor" idea has no documented mechanism. None is proposed here.

One more finding: the five-hour limit hits behind idea 2 were mostly in itay's own Claude Code
cloud sessions, which the plane does not run. Nothing in this repository can resume those.

## 2. Tasks that can start now

These avoid the files of chat Phase 1 (`conversation-v1`, migration 066, task create, Missions
conversation view) and of the PWA thread (manifest, service worker, install and push). None bumps
the API version, so none collides with Phase 1's 2.42.

| ID | Task | Ideas | Model, effort | Files | Approvals needed |
| --- | --- | --- | --- | --- | --- |
| A1 | Codex quota: read the app-server's rate-limit RPC and notification | 1 | Opus 5.5, high | `packages/adapters/src/codex-app-server-runtime.ts`, `codex-app-server-protocol.ts`, `codex.ts` (manifest note), `apps/api/src/modules/quota-probe.ts`, `runtime-catalog.ts`, tests | Live read-only check on the box with itay's Codex login (RC, no task run, no quota spend beyond one RPC) |
| A2 | Quota chip says why it is unknown | 1 | Sonnet 5.5, medium | `apps/web/src/shell/runtime-registry.ts`, `Agents.tsx`, tests | None (web only). Turning the Claude probe on is itay's box config step. |
| A3 | Needs-you link opens the pending approval | 3 | Sonnet 5.5, high | `apps/notifier/src/notifier.ts`, notifier tests, `apps/web/src/shell/routes.ts` plus the approval card's focus | Notifier reinstall on the box (itay) |
| A4 | Approval waits pause the run clock (decided 2026-12-12) | 3 | Opus 5.5, high | Session runner and `timeoutGuard`, orchestrator legacy timers, Codex app-server timer, `setup/run-as-agent` (new wrapper verb) | Plane redeploy plus root-owned wrapper change on the box (itay) |
| A5 | Prove what a limit does to an owner task and to an `@mention` task; cool down repeated `limit-paused` pushes | 2 | Sonnet 5.5, medium | `apps/api/test/` (new failover cases), `apps/notifier/src/notifier.ts`, `state.ts` | Notifier reinstall (itay) |
| A6 | Config check before restart | 9 | Sonnet 5.5, medium | New `apps/api/src/bin/config-check.ts`, `apps/api/package.json` script, `docs/autopilot/deploy-pipeline-design.md` and runbook step | None to build; using it on the box is itay's |

Detail per task:

- **A1.** First get the exact request and response shape of `account/rateLimits/read` and the
  `account/rateLimits/updated` notification from the SDK-bundled binary (0.154.0), from its own
  schema output if it can print one, otherwise from a live read on the box. Then add a
  `codex-app-server-rate-limits` probe kind that writes the existing `provider-api` observations
  (no migration), and map the notification inside app-server runs to `usage.updated` /
  `limit.approaching` / `limit.hit`. `reportsLimits` turns true only for the app-server execution
  owner; the SDK path stays honest at false. Keep K3's rules: no credential in any table, log or
  read; a failed probe changes nothing. Gate plus a fake app-server drive in the cloud; one
  read-only RPC on the box before the claim "verified".
- **A2.** The chip should tell "this runtime has no probe" apart from "the probe exists but is off"
  and "no reading yet". It reads `GET /api/scheduler/status`, which the web already calls.
- **A3.** The link becomes `/#/missions/<id>` plus the approval it is about, and the Web scrolls to
  and focuses that approval card. The notification text stays as it is: task ID and rule only.
- **A4.** All four places that enforce the per-run limit move together (log entry 2026-12-12). A
  separate approval timeout still cancels a run whose approval is forgotten. This is the item that
  makes phone approvals usable, because a phone answer is slower than a desk answer.
- **A5.** Tests only for the behaviour: owner task on the plane lane with a limit hit, with and
  without `overrides.assistantId`, on the agent lane where only Claude can launch. The result
  decides whether B3 is needed. The notifier change is a per-task cooldown on `limit-paused`.
- **A6.** A small command that loads the config file exactly as the plane does, reports every
  `*ConfigProblems` result and a duplicate key, and exits non-zero. The deploy design's guard rails
  gain one line: run it before a restart.

A1, A2, A3, A5 and A6 touch disjoint files and can run in parallel. A4 touches the session runner
and the orchestrator; run it alone, and check Phase 1's diff before starting.

## 3. Tasks after chat Phase 1 merges

Each of these bumps the API version or edits Missions files that Phase 1 owns. Take version
numbers in merge order, starting at 2.43.

| ID | Task | Ideas | Model, effort | Files | Approvals |
| --- | --- | --- | --- | --- | --- |
| B1 | "Doing now" line on Processes rows | 4 | Opus 5.5, medium | Task list read (`tasks.ts`, `server.ts`), `packages/core` task read type, `apps/web` Processes view | None |
| B2 | "Then run…" in Missions (dependency wait from the composer) | 6 | Sonnet 5.5, high | Missions composer and task detail (web only; the wait route exists) | None |
| B3 | Per-task "wait for this agent" on a limit (only if A5 shows the gap) | 2 | Opus 5.5, high | Task intent, `orchestrator.ts` failover branch, router, web chip | None |
| B4 | Diff review with comments as a follow-up | 5 | Opus 5.5, high | New guarded `GET /api/tasks/:id/diff`, web viewer, delivery through Phase 1 (and Phase 2 when live input is on) | None to build; live input needs Phase 2's box probe |
| B5 | G4 review subtask (separate checking agent) | 10 | Opus 5.5, high | `subtasks.ts`, verification coordinator, criterion ledger | Paid run for the live drive (itay) |

Notes:

- **B1.** The plane computes `lastActivity: { type, summary, at }` from the events table at read
  time, redacted like every other event summary. No new stream. It has to stay inside the remote
  read budget, so it rides on the list read the web already polls.
- **B4.** The diff route must go through the workspace authority (path inside the task's worktree,
  realpath), cap size, skip binaries and run redaction. It is read-only and needs `tasks.read`.
- **B5.** Cross-agent review (Codex checking Claude) needs Codex on the agent lane, so the first
  version reviews with the same agent in a fresh session.

## 4. Security model for phone approvals

The rule that does not move: **an agent never approves for the user.** Nothing in this plan adds an
automatic approval, and the read-only pass stays in shadow until itay's D1 on its own proposal.

What holds today, and stays:

1. The only thing that answers a permission request is the plane's approval route, called by an
   owner session that holds `commands.write`. On the phone that is the private Web link: Tailscale
   Serve (tailnet only), Google OIDC owner pin, CSRF checks, session expiry.
2. The decision is recorded before the agent gets the answer, and approve-once covers one request.
3. A forgotten approval ends in a cancel, never an allow. A4 keeps a separate approval timeout for
   this.
4. The notification carries no command text, path or goal: task ID and rule only. The ntfy topic
   travels through a third-party server, and the docs treat the topic URL as a secret because
   anyone who has it can read it.

Rejected: **Approve and Deny buttons inside the ntfy notification.** An ntfy HTTP action would
have to carry either a bearer credential or a signed one-time URL. That credential would sit in a
message stored on a third-party server and shown on the lock screen, readable by anyone with the
topic, and it would invite a one-tap decision on a command the user has not seen. Same verdict for
an HTTP endpoint on the plane that ntfy could call: it would be a second approval path outside the
OIDC session.

Acceptable later, in the PWA thread's scope: **Web Push from the installed PWA.** The payload is
end-to-end encrypted to the browser (VAPID), so the third-party push service cannot read it. Its
buttons may only open the app on the approval; the decision still happens inside the authenticated
session, with the command visible. That needs no new plane approval path.

Out of scope here: a `PermissionRequest` hook for itay's own interactive Claude Code sessions (the
`claude-remote-approver` pattern). Those sessions are not plane runs. If wanted, it is a Cockpit
item (Cockpit owns `~/.claude`), and it must fail closed: on timeout it falls back to asking at the
terminal, never to allow.

## 5. Overlaps with work in flight

- **Chat Phase 1 (API 2.42, migration 066, in flight).** Owns `conversation-v1`, task create,
  `conversation_id`, the Missions conversation view and sticky `preferSame`. This plan stays off
  those files until it merges; B1 to B5 come after it. Idea 2's visible resume card is chat Phase 5,
  not a new task. Idea 5's delivery is Phase 1 and Phase 2.
- **PWA thread (starting).** Owns the manifest, service worker and install flow, and would own Web
  Push. A3 only changes the link the notifier sends and how the Web opens it; if the PWA thread
  changes routing, A3 rebases onto it.
- **Read-only pass (shadow on the box).** Untouched. A4 edits the session runner's approval flow, near
  the read-only pass's hook point; check the read-only pass code before A4 starts so the two do not
  drift.
- **Notifier.** A3 and A5 both edit `apps/notifier/src/notifier.ts`: one PR, or run them one after
  the other.

## 6. Decisions for itay

- **D1.** Approve the order in sections 2 and 3 (recommended: A1, A2, A3+A5 as one notifier PR,
  A6 in parallel; A4 alone; then B1, B2, B5 after Phase 1; B3 and B4 when their prerequisites
  land).
- **D2.** Turn on the K3 Claude probe on the box (`scheduler.quotaProbe: true`). It calls one fixed
  Anthropic endpoint every 15 minutes with the plane user's own Claude credential. Recommended: yes.
- **D3.** Codex app-server approvals (idea 8): spike after the OpenAI-terms check (D6 in the chat
  plan), or drop. Recommended: spike after D6.
- **D4.** Send ideas 7 and 12 to the IO V2 / Provider Lab project. Recommended: yes.
- **D5.** Should a needs-you push include the tool name only (for example "Bash"), never its
  arguments? Recommended: no for ntfy; revisit with Web Push.
