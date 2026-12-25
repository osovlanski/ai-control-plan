# Chat-first Missions: direct Send, route chip, follow-ups (PROPOSED)

Status: **PROPOSED**, docs only. Nothing here is built. Written 2026-12-16 against `main` at `b4d50e0`
(after #501). Owner: itay. Every "today" claim below cites the code it was read from; where this
document and the code disagree, the code wins.

## 0. The short answer: where is the Send button?

It is missing on purpose, and the reason is not cosmetic. The Missions composer
(`apps/web/src/NewTask.tsx`) is a two-step flow: **Preview routing** creates an unstarted mission,
routes it and composes it, and only then does a separate **Run recommended / Run composed** button
start it with the composition digest you saw. The conversation view says "Replying to the agent isn't
available yet" (`apps/web/src/shell/MissionShell.tsx`, `apps/web/src/shell/FollowUpComposer.tsx`)
because follow-up delivery is behind `sessionInput.enabled`, which defaults to `false`.

What is missing is product work, not plumbing. The plane already has almost every piece a one-click
Send needs (§2). This plan puts them behind one button, with guards that keep the approval,
billing and isolation boundaries where they are.

Update 2026-12-24 (API 2.57). A preview creates nothing: `POST /api/tasks/preview` answers the route, the
composition, the estimate and the plan for a mission that does not exist, and Send or Run creates it. A
question needs no repository choice: where the workspace has a repository named `chat`, the composer uses it
by itself and does not list it. The terminal-style view (`apps/web/src/shell-view/`) and `aos` still create
the mission first.

## 1. Goal and non-goals

**Goal.** Missions becomes itay's main chat. He types, presses Enter, and the plane picks the agent,
starts it and shows why it chose that agent. Follow-up messages stay in the same thread. When an agent
hits a limit, the work moves on (or waits) without him choosing Codex or Claude by hand.

**Non-goals for this plan.**

- No change to approval mode, `permitPartial`, `permitAmbient`, the repo allowlist or the agent-lane
  boundary. One click must not loosen anything that two clicks protect today.
- No new polling loop. The web read budget (#501, `apps/web/src/board/poll.ts`,
  `apps/web/src/read-budget.ts`) is not touched by any phase here.
- No public exposure. The chat runs on the private Tailscale link and loopback only. #373 stays local.
- Itay's other four items (history bookmarks, scheduled missions UI, Provider Lab naming, account
  menu placement) are separate work.

## 2. What exists today

| Piece | Where | State |
| --- | --- | --- |
| Web composer, preview then run | `apps/web/src/NewTask.tsx` | Two clicks. `Ctrl/⌘+Enter` previews. Sends `repoPath` as free text, never `runAs`. Uses a create `idempotencyKey` only for ideas. |
| Create and propose in one call | `POST /api/tasks` with `propose: true`, `buildProposal` in `apps/api/src/server.ts` | Shipped (API 2.14). Returns `{ eligible, assistantId, ruleFired, summary, candidates, compositionDigest }`. This is what the phone MCP path uses. |
| Confirmed, idempotent start | `POST /api/tasks/:id/start` with `confirm: { assistantId?, compositionDigest? }` and `idempotencyKey` | Shipped (2.14). A changed route answers 409 `route_changed` with a fresh proposal and starts nothing. A full account answers 202 `queued`. The web `api.start` does not send `confirm` or `idempotencyKey` yet. |
| Chat loop in the terminal | `aos run`, `aos shell` (`apps/cli/src/run.ts`, `shell.ts`) | Live PASS 2026-12-12 on the agent lane: type, preview, `y`, stream, approve, result (`docs/autopilot/p0-daily-driver-readiness.md`, "Interactive acceptance"). This is the behaviour the web should match, minus the `y`. |
| Routing | `apps/api/src/modules/router.ts` | Approval-mode and partial-profile filters apply whenever the composer is on (lines 360-364). Unknown quota sorts as 50% (line 141). `preferSame` exists for K11 continuations. |
| Advisory estimate with billing kind | `GET /api/tasks/:id/estimate`, `docs/contracts/run-estimate-v1.md` | Shipped. `spend.billing` separates `api` (metered dollars: OpenRouter, Bedrock) from subscription quota. |
| Automatic failover | `config.failover` (personal: `auto: true`, triggers `quota`, `rate_limit`, `provider_unavailable`), cooldowns, `HANDING_OFF`, K11 context continuation | Shipped. It needs a second eligible candidate to fail over to (see the agent-lane row). |
| Agent lane (secure interactive runs) | `runAs: "agent"`, `execution.agentUser` | Ready for repository-bound tasks. **Only Claude can launch as the agent user**; Codex is filtered "cannot launch as the agent user". On the secure lane, automatic routing has one candidate today. |
| Repository-less tasks | `orchestrator.compositionUnbindable` → `no_repository` | Refused 422 under `composer.requireRevision`. Step C of the readiness doc (scratch binding) is not built and waits on an owner decision. |
| Follow-ups into a live session | `docs/contracts/session-input.md`, `apps/api/src/modules/session-input.ts`, `ClaudeCodeSessionInputAdapter`, Codex app-server receipt v2 | Built and tested behind `sessionInput.enabled: false` plus a per-session grant. Claude delivery is proven from the CLI transcript; Codex needs the opt-in app-server transport. Not proven across the agent-user boundary. Not enabled on the box. |
| Web follow-up composer | `FollowUpComposer.tsx`, rendered only in `StandaloneShell.tsx` | Renders an input only when the capability is on and the mission has a live session. |
| Run limit | `DEFAULT_MAX_RUNTIME_MS` 30 min | Approval waits still count against it. "Pause the clock during approval waits" is an owner decision from 2026-12-12 that is not built. |
| Tool approvals on the agent lane | read-only pass | Shadow only. Every tool call still asks. |

Two consequences shape the order of work:

1. **"Stop choosing Codex vs Claude" is mostly a lane problem, not a UI problem.** On the secure lane
   the router has only Claude, so there is nothing to choose and nothing to fail over to. Real
   automatic choice needs Codex on the agent lane, which is waiting on itay's OpenAI-terms check.
   The chat can ship before that, but it should say "Claude (only agent available on the secure
   lane)" rather than pretend it weighed two.
2. **A web Send today would fail for most chat-style prompts**, because chat prompts often have no
   repository (R2) and the web never sends `runAs: agent`. Phase 0 has to pick a repository and the
   lane, or it ships a button that answers 422.

## 3. Target experience

```
┌──────────────────────────────────────────────────────────────┐
│ Fix the flaky polling e2e test                               │
│                                                              │
│ [repo: ai-control-plan ▾]  [Auto ▾]            Preview  [➤]  │
└──────────────────────────────────────────────────────────────┘
  Enter sends · Shift+Enter new line · @codex or @claude picks the agent

  You · 10:14   Fix the flaky polling e2e test
  ● Claude · auto (why?) · Running              ← route chip; "why?" opens ruleFired + candidates
  Agent  Reading apps/web/e2e/polling-budget.spec.ts …
  ⚠ Approval: run `pnpm --filter @agent-plane/web test:e2e`   [Approve] [Deny]
  You · 10:21   also check the visual baseline                 ← follow-up in the same thread
  ✓ Done · verification passed · Mission details
```

Send = create with `propose: true` → guard → confirmed start, in one click. Preview stays as a
secondary action and becomes the forced path whenever a guard trips (§4, Phase 0b).

## 4. Phases

Each phase is one PR unless noted, and each ends with a runtime drive and one verdict.

### Phase 0a. Plane: tell the web which lane it may use (additive, API 2.41)

- `GET /api/workspace` gains `execution: { agentUser: boolean }`, so the web knows whether it may
  send `runAs: "agent"`. It is already told `repoAllowlist` and `mcp.repos`; the remote listener
  already answers with aliases only.
- No migration, no new capability, no Cockpit impact (Cockpit does not read `/api/workspace`).
- Owner of the change: `apps/api/src/server.ts` workspace handler, `packages/core/src/contracts.ts`
  version bump, one test. Model: Sonnet 5.5.

### Phase 0b. Web: a real Send button (no contract change beyond 0a)

Files: `apps/web/src/NewTask.tsx` (or a new `shell/MissionComposer.tsx` that `NewTask` keeps using
for Preview), `apps/web/src/api.ts` (additive: `start` accepts `confirm` and `idempotencyKey`;
`createTask` already accepts `propose` and `idempotencyKey`). Nothing in `poll.ts`, `read-budget.ts`
or `useBoard.ts` changes.

Behaviour:

1. **Enter sends**, Shift+Enter is a new line, the ➤ button does the same. Preview stays as a
   secondary button and `Ctrl/⌘+Enter` keeps meaning Preview.
2. **Repository chip** above the input: a picker over `repoAllowlist` (aliases on the remote link),
   defaulting to the last one used in this browser. With no repository, Send is replaced by a line
   that says why ("Chat missions need a repository until repository-less runs are decided") and
   Preview stays available.
3. **Lane.** When `execution.agentUser` is true, Send creates with `runAs: "agent"`. Preview keeps
   today's plane-lane behaviour unless the owner decides otherwise (D3).
4. **One idempotency key per send**, generated before the first request and reused on retry, for
   both the create (`task.create`) and the start (`task.start`, derived as `<key>:start`). A double
   Enter or a lost response makes one task and one run, never two.
5. **The guard**, a pure function of the proposal and one estimate read. Send starts directly only
   when all of these hold; otherwise it stops at the preview it already has and says which rule
   stopped it:
   - `proposal.eligible` is true and a `compositionDigest` is present (composer on);
   - the estimate's `spend.billing` is not `api` (no metered spend without a click: D2);
   - the composition's permission is not elevated beyond the workspace mode;
   - not a parallel start (Compare and Race stay explicit).
6. **Start with `confirm: { assistantId, compositionDigest }`.** A 409 `route_changed` shows the fresh
   proposal and starts nothing; the user presses Send again. A 202 `queued` shows "Queued: waiting for
   an account" with the reason. Wording never runs ahead of the plane's answer.
7. **Route chip** on the new mission: assistant, rule (`ruleFired`), and a "why?" that lists the
   candidates and their filter failures from the proposal already in hand. No extra read.

Reads per Send: create (1), estimate (1), start (1). The existing board cycle picks the mission up.
Model: Opus 5.5.

### Phase 1. Threads: follow-ups as missions in one conversation (contract, API 2.42, migration 066)

Status 2026-12-16: built on itay's answers D4a and D5a (contract `docs/contracts/conversation-v1.md`).

A completed mission cannot take input (session-input contract, "Completed: reject new input"), so a
chat needs a container above missions.

- **Contract `conversation-v1`** (`docs/contracts/conversation-v1.md`, schema under `contracts/`):
  `tasks.conversation_id` (nullable, indexed); `POST /api/tasks` accepts `conversationId`;
  `GET /api/conversations` (recent, paged) and `GET /api/conversations/:id` (ordered missions with
  goal, route, state, verdict). Reads under `tasks.read`; creating under the existing create grants.
- **Why not `parentTaskId`.** Subtasks (migration 063) mean decomposition: a parent adopts children
  and limits their count. A conversation is a sequence of peers. Overloading the parent link would
  break qcq-06 budgets and estimates.
- **Sticky agent.** A new message in a conversation routes with `preferSame: <last assistant>`, the
  rule K11 already uses. The chip then says "prefer-same: continuing on Claude". A filter failure on
  that assistant falls through to normal routing, and the chip says so.
- **Continuation context.** The new mission carries a short, redacted digest of the previous
  missions in the thread (goals, final summaries, branch and worktree names), built by the plane at
  create time and stored on the task, not assembled in the browser.
- Cockpit: not a consumer. MCP `create_task` can take `conversationId` later (mcp-tools v1,
  additive). Model: Opus 5.5.

### Phase 2. Live follow-ups into a running session

Status 2026-12-24: built, waiting for `sessionInput.enabled: true` on the box (itay). The probe question
below is answered without host work: the CLI confirms each message on its own stdout, so the plane never
needs to read the agent user's files (`docs/contracts/session-input.md`, "A receipt that needs no access
to the CLI's files"). Only Claude Code takes messages mid-run.

- Prerequisite probe (box, read-only, itay present): does `ClaudeCodeSessionInputAdapter` deliver to
  a run launched through the agent-user wrapper? The adapter reads the transcript under the running
  user's `~/.claude/projects`; on the agent lane that is `aos-agent`'s home, which the plane user may
  not be able to read. If it cannot, the fix is a wrapper verb or a receipt path, which is host work.
- Then: `sessionInput.enabled: true` on the box (itay), and the Missions conversation renders
  `FollowUpComposer` for live sessions. A message to a finished mission becomes a Phase 1 follow-up
  mission instead, and the UI says which of the two happened.
- No contract change; the session-input routes and ledger exist. Model: Opus 5.5 (Fable for the
  host part if a wrapper verb is needed).

### Phase 3. Per-message override

- A leading `@claude`, `@codex` or `@<assistant id>` becomes `overrides.assistantId` at create; the
  picker in the composer sets the same field. An ineligible target is shown with its filter failure
  ("Codex cannot launch as the agent user") and nothing starts. The mention is stripped from the goal.
- No contract change. Web only. Model: Sonnet 5.5.

### Phase 4. Provider-neutral conversation log for cross-agent handoff

- Extend `conversation-v1` to v1.1 with a message log: user messages, agent final summaries and
  artifact references (commits, PRs, files), redacted before persistence, never raw transcripts.
- Failover and Phase 3 overrides feed it into the K11 continuation envelope, so Codex picking up from
  Claude reads the same thread the user sees.
- Model: Opus 5.5. Contract review before implementation.

### Phase 5. Failover you can see

- Event cards in the thread for `HANDING_OFF`, `LIMIT_PAUSED` (with resume time) and cooldowns.
  Read from existing events; no new state.
- Real cross-provider failover on the secure lane waits on Codex running as the agent user (D6).
  Until then the honest card is "Claude hit its limit; resumes at 14:05".
- Model: Sonnet 5.5.

**Order:** 0a → 0b → 3 (small, independent) → 1 → 2 (needs the box probe) → 5 → 4.
0a and 0b can be one PR if itay prefers, since 0a is a few lines.

## 5. Contract changes (all land in `ai-control-plan` first)

| Phase | Change | Version | Cockpit |
| --- | --- | --- | --- |
| 0a | `/api/workspace` `execution.agentUser` | 2.41, additive | No re-vendor |
| 0b, 3, 5 | None | none | none |
| 1 | `conversation-v1`: `tasks.conversation_id`, create field, two reads, migration 066 | 2.42 | Not consumed; vendor only if Cockpit later shows threads |
| 2 | None (session-input routes exist); config change on the box | none | none |
| 4 | `conversation-v1.1` message log | 2.4x | Not consumed |

Optional polish for 0b: put `billing` on the proposal itself so Send needs no estimate read. That is
an additive proposal field (also visible to MCP), so it is a separate decision.

## 6. Risks and how each is held

| Risk | Guard |
| --- | --- |
| A paid provider runs on one keystroke | Send never starts when the estimate says `billing: api`; that path always stops at Preview. Enabling OpenRouter or Bedrock in auto routing stays itay's approval. |
| One click weakens approvals | Send changes when the run starts, not what it may do. Approval mode, every tool prompt and the composition digest check stay as they are. Approvals render in the thread (already true in `MissionConversation`). |
| Wrong or unlisted repository | The chip offers only `repoAllowlist` entries; the plane still refuses anything else (403). No repository means no Send (R2). |
| Duplicate tasks or runs | Idempotency keys on create and start; the plane's 2.14 records make a replay return the first answer. |
| Route drift between propose and start | `confirm` makes the start refuse with `route_changed`; the UI shows the fresh proposal and does not retry on its own. |
| "Auto" is really "Claude only" | The chip names the rule and the candidate count from the proposal, so a one-candidate route reads as such. |
| 30-minute limit counts approval waits | Show `maxRuntimeMs` from the composition on the chip. The clock-pause decision (2026-12-12) is the real fix and is out of scope here. |
| Read budget on the private link | No new loop. Three requests per Send. `e2e/polling-budget.spec.ts` must stay green. |
| Follow-ups across the agent-user boundary | Phase 2 starts with a read-only probe; nothing is enabled on the box until it passes. |
| Agent-lane login expiry | Existing failure surfaces as a mission error; the thread shows it. No change. |

## 7. Test plan

**Phase 0a.** API test: workspace answer carries `execution.agentUser` for a config with and without
`execution.agentUser`; remote listener shape unchanged. Drive: `curl` against `pnpm dev`.

**Phase 0b.** Unit: the guard function over fixture proposals (eligible, no digest, `billing: api`,
no candidate, parallel). Component: Enter sends, Shift+Enter adds a line, Ctrl/⌘+Enter previews, no
repository disables Send with the reason. e2e with fake assistants (`pnpm --filter @agent-plane/web
test:e2e`): Send → mission running with a route chip; double Enter → exactly one task (count via
`GET /api/tasks`); forced `route_changed` → fresh proposal shown, nothing started; `billing: api`
fixture → stops at Preview; 202 queued → queued wording; `polling-budget.spec.ts` green. Runtime
drive: `pnpm dev` with fake assistants, screenshots of each state. Live check on the box after deploy:
itay sends `What is 1+1?` in `ai-control-plan` once (quota spend, his approval).

**Phase 1.** Migration test, idempotent create with `conversationId`, cross-workspace read refusal,
`preferSame` routing in a conversation and fall-through when the previous assistant fails a filter,
contract schema test. Drive: two missions in one conversation through `curl`, then the web thread.

**Phase 2.** Existing session-input suites, plus the agent-lane delivery probe on the box (evidence
file, no transcript content). Web e2e with the fake session-input adapter.

**Phase 3.** Unit: mention parsing (leading only, unknown id, ineligible target). e2e: `@codex` on a
fixture where Codex fails a filter shows the failure and starts nothing.

All phases: `pnpm typecheck && pnpm lint && pnpm test`, plus the verdict rule in `AGENTS.md`.

## 8. Open decisions for itay

Recommended option first.

- **D1. What Enter does.** (a) Send and start, Preview as the secondary button. (b) Keep Preview as
  the default and add Send next to it.
- **D2. What forces Preview.** (a) Metered `api` billing, no repository, parallel starts, a missing
  digest. (b) Also any mission estimated above a share of the current window (pick the share).
- **D3. Lane for web missions.** (a) Send uses the agent lane whenever it exists; Preview keeps the
  plane lane for now. (b) Every web mission uses the agent lane. (c) No lane change.
- **D4. Threads.** (a) New `conversationId` (Phase 1). (b) Reuse `parentTaskId`.
- **D5. A message to a finished mission.** (a) A new mission in the same thread, same agent preferred,
  with the thread digest. (b) Refuse and ask for a new chat.
- **D6. Codex on the agent lane** (the OpenAI-terms check already on your list). Needed before auto
  routing has a real choice on the secure lane and before cross-provider failover works there.
- **D7. Repository-less chat** (readiness Step C). (a) Agent-lane scratch directory (host work,
  Fable). (b) Plane-lane scratch (outside G0). (c) Keep refusing.
- **D8. Live follow-ups on the box.** Enable `sessionInput` only after the Phase 2 probe passes.
