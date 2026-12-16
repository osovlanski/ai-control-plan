# Design and UX ideas checked against the repo (PROPOSED)

Status: **PROPOSED, plan only (2026-12-16).** Nothing here is built. Written in a cloud container
from `main` at `e4392b5` (API 2.42) and the project notes. No OCI host was read.

Input: a second ideas doc written without repository access ("Design and UX ideas for Agentic OS",
2026-12-16), with 12 ranked ideas taken from public design writing (Linear, Smashing, Nielsen,
HatchWorks, Warp, Claude Code desktop, WebKit). It already left out what it knew existed (rail,
Spotlight, needs-you, PWA, pin and archive, Scheduled). This document checks each idea against the
code and the work in flight, then proposes tasks and an order for itay to approve. Same approach
as `docs/agentic-os-external-ideas-plan.md`; task IDs here start with **U** so they never clash with
that plan's A and B tasks.

## 0. Summary

- **The top three are real gaps, and all three can be built mostly in the Web on reads that
  already exist.**
  - **Step rows with detail levels (idea 1).** The expanded mission view prints the last 100 raw
    events as one line each (`tool · started`, `tool · completed`, ...), and the compact view keeps
    only three messages. Nothing pairs a tool's start and end, groups similar calls or measures
    them. The events read already carries `toolUseId`, tool name and timestamps, so grouping is a
    pure Web function. No API change.
  - **Precise status text (idea 2).** Today the words are generic: "Working on it", "Waiting for
    your approval", "Paused at a usage limit" (`NEXT_STEP` in `MissionShell.tsx`), and the
    Processes `STAGE` cell shows only the stage. The facts for a precise line exist in the plane
    (stage rule, the pending approval's summary, the wait's reason and `notBefore`, quota blockers
    with `resetsAt`, the last tool event), but no read joins them. This merges with the earlier
    plan's **B1** ("doing now" on Processes): one plane task, then one Web task. On Send the
    composer disables both buttons and shows "Preparing…" until create, estimate and start all
    answer; an instant pending row is Web only.
  - **Pre-run card (idea 3).** Send already stops at a preview whenever the route can't be
    confirmed or the run is paid (`chat-send.ts`), and the preview already shows agent, model,
    composition, estimate and routing evidence. What is missing is one short card for a risky or
    long run that **starts** cleanly, with the permission mode, budget cap, run limit, time range
    and what counts as done, editable before it starts. Every edit it needs exists as a composition
    override (`POST /api/tasks/:id/compose`, `overrides.policy.permission` and `budget`), and the
    composer only lets an override **tighten**. The plane has no planned step list before a run,
    so the card shows plane facts, never invented steps.
- **Two ideas fold into others.** Generative UI cards (12) become typed rows for event types the
  plane already emits (test results, verification, approvals, limits), inside U5. The per-task part
  of the autonomy dial (8) becomes the permission control on the pre-run card (U6).
- **One part is rejected.** Agent-authored UI components (12 as written) and an autonomy dial that
  **loosens** approval from the Web (8, "acts alone"). Section 4 gives the reason.
- **Two ideas are deferred:** panes in a grid (11) and side chat (9). Each depends on chat work
  not built yet.
- **Three tasks can start now** without touching files of the threads in flight (A3+A5 notifier
  link and limit tests, #517; A4 run clock, next after A1 merged as #514).

Verdict for this document: **SKIP** (docs only, no runtime surface).

## 1. Idea by idea

| # | Idea | What exists on `main` | Gap | Overlap | Recommendation |
| --- | --- | --- | --- | --- | --- |
| 1 | Collapsed step rows, Summary / Normal / Verbose | `MissionConversation` (`apps/web/src/shell/MissionShell.tsx`) shows raw events: last 3 messages compact, last 100 events expanded. Events carry `toolUseId`, `tool`, `command`, `ts` (`packages/core/src/events.ts`). The snapshot re-reads every event every 4 s (`useMissionSnapshot.ts`), though `GET /api/tasks/:id/events?since-seq=` exists. | Pairing, durations, grouping, a level switch, typed rows. | A3 (running) edits the same view to focus an approval card. | **Build** U5 after A3+A5 merges. Also switch the read to `since-seq`, which cuts the remote read cost of long runs (#501 budget). |
| 2 | Precise status line, instant send confirmation | Stage v1 with one `rule` (`task-stage.ts`); `describeState` reasons; `WaitingSummary` (wait reason, next check, blockers); approval summaries in events. On Send the composer shows "Preparing…" until start returns (`NewTask.tsx`). | A joined sentence (verb, object, until) on list and detail reads; the failing tool's name; a pending row on Send. | Earlier plan's B1 (`lastActivity` on the list read). | **Build** U3 (plane) now, then U4 (Web). U3 replaces B1. |
| 3 | Pre-run "run contract" card | Send preview path; `Composition.tsx`; `TaskEstimate.tsx` (duration and wait ranges, spend); composition `maxRuntimeMs` (API 2.38); tighten-only overrides (`composer/policy.ts`). | A short card for risky or long runs that would otherwise start directly; edit through overrides; Run / Edit / Cancel. | Earlier plan's B2 ("then run" in the composer) edits the same composer. | **Build** U6 after U4. Trigger rule is decision DU2. |
| 4 | Process tree, subagent pills | qcq-06 subtasks (`parent_task_id`, depth one, `GET /api/tasks?parentTaskId=`); parallel compare/race sessions (`groupId`, `api.sessionsByParent`). List rows carry no parent id. Claude's own subagents appear only as tool calls. A handoff is a new run of the same task, not a child. | Parent id and child count on list rows; indented children on Processes; pills on the mission header. | Subtasks are rare until the earlier plan's B5 (G4 review subtask) creates them. | **Build** U9 after B5. Claude subagent calls show as nested step rows in U5, not as processes. |
| 5 | "Where we left off" card | Task detail has the envelope: `completed`, `remaining`, `decisions`, `nextAction`, changed files (`TaskDetail.tsx` lists them). Budget read has cost. History prefs show the per-browser pattern (`historyPrefs.ts`). | A short card at the top of a mission opened after a gap; what happens if you don't answer. | The "if you don't reply" line needs A4's approval timeout. | **Build** U8 after U3 and U5. Show "not recorded" when the envelope is thin, never a guess. |
| 6 | Quiet shell: dimmer rail, warm greys, colour only for status | All colours are tokens (`apps/web/src/styles/tokens.css`), status dot colours fixed (#495). Cool blue background, coloured icon backgrounds in places. | Token values and a few rules. | Touches global CSS, so it shifts every screenshot. | **Build** U1 now, alone among Web PRs, small. |
| 7 | Badge on the app icon and title | PWA installable (#513): manifest, static-shell service worker, no Web Push. Needs-you count already computed (`NeedsYouBadge.tsx`). `document.title` set per route (`App.tsx`). | `navigator.setAppBadge(n)` from the page, `(n)` in the title. | The service worker can only set a badge on a push, and there is no push yet. | **Build** U2 now, page side only. On iOS the badge needs notification permission: DU6. |
| 8 | Autonomy dial per agent | Three approval modes: `read-only`, `prompt-on-escalation`, `auto-approve` (`runtime-kinds.ts`); workspace `approvalMode` plus `risk_permission` in config; composer picks the strictest and refuses any override that loosens. | A per-task control in the Web; a readable view of each agent's level. | U6. | **Build** the tighten-only per-task part inside U6. **Reject** loosening from the Web. "Plans and waits" has no provider-neutral mode: DU3. |
| 9 | Side chat on a running mission | Chat Phase 1 threads (#510); Phase 2 (live input) needs a box probe; Phase 4 (provider-neutral log) not started. | A question that reads the mission but never writes to it. It costs a run. | Chat Phases 2 and 4. | **Defer** (DU4). Later shape: a read-only aside mission, outside the thread. |
| 10 | Board view for missions | Stage v1 values are the columns already (`queued`, `working`, `verifying`, `needs-you`, `done`). Missions home list (`MissionHistory.tsx`) reads the polled list. | A List / Board switch. | Uses U4's status words. | **Build** U10 after U4, Web only. |
| 11 | Panes in a grid (thread, terminal, diff, preview) | Detail tabs (`shell-view/DetailTabs.tsx`). No diff route (earlier plan B4). | Everything. | B4, Phase 2. | **Defer** until the diff viewer and live input exist. |
| 12 | Generative UI cards from the agent | Plane already emits typed events: `approval.requested`, `test.result`, `verification.result`, `file.changed`, `limit.hit`. | Rendering them as cards. | U5. | **Fold** typed cards into U5. **Reject** agent-defined components and actions. |

## 2. Tasks that can start now

These avoid the files of the work in flight: A4, next now that A1 merged as #514
(`packages/adapters/src/codex-app-server-*`, session runner, orchestrator), and A3+A5 in #517
(`apps/notifier/`, `apps/web/src/shell/routes.ts`, the approval card in `MissionShell.tsx`, new
failover tests).

| ID | Task | Ideas | Model, effort | Files | Approvals needed |
| --- | --- | --- | --- | --- | --- |
| U1 | Quiet shell tokens | 6 | Sonnet 5.5, medium | `apps/web/src/styles/tokens.css`, `navigation.css`, `shell.css` (rules only) | None. Lands on the box at the next deploy (itay). |
| U2 | App badge and title count | 7 | Sonnet 5.5, medium | New `apps/web/src/pwa/badge.ts` + test, `NeedsYouBadge.tsx` (one call site), `App.tsx` title | None |
| U3 | Plane status line on task reads | 2 (+ earlier B1) | Opus 5.5, high | New `packages/core/src/task-status.ts` + tests, task list and detail read in `apps/api/src/server.ts` / `modules/task-stage.ts`, `docs/contracts/` task-stage doc (additive), `contracts.ts` version 2.43 | None. Cockpit vendors task-stage pinned; it picks this up only when it re-vendors. |

Detail per task:

- **U1.** Rail and side panels a few steps dimmer than content, greys warmer and less blue, fewer
  divider lines (soft contrast instead), smaller icons without coloured backgrounds. Colour stays
  only for status (the four status dot colours and tone tokens do not change). Contrast must stay
  WCAG AA for body text and labels; check with the e2e suite and before/after screenshots of
  Missions, Overview, Agents and a mission view at desktop and phone width.
- **U2.** One function owns the count: needs-you missions, from the list the Web already polls. It
  calls `navigator.setAppBadge(n)` / `clearAppBadge()` when supported and silently does nothing
  otherwise, and prefixes the title with `(n)`. It never asks for notification permission. No
  service worker change: a badge while the app is closed needs Web Push, which is later work.
- **U3.** A pure function in core builds `status: { text, verb, object?, until?, tool? }` from
  facts the plane owns: stage rule, the pending approval's event summary, the active wait's reason
  and `notBefore`, quota blockers' `resetsAt`, the last tool event (start without an end = "doing
  now"), and the last `tool.failed` / `error` with its tool name. Examples: "Waiting for your
  approval: Bash", "Codex at its limit, retrying at 14:05", "Running tests (41 s)". It rides on
  the list and detail reads (one additive field), so no new polling and no SSE per row. Rules:
  the text passes the same redaction as event summaries; the public mission projection
  (`public-mission-reads.ts`) and MCP `get_task` keep their allowlists and do **not** gain the
  field in this task; the notifier does not use it (ntfy stays task ID plus rule only, earlier
  plan section 4). This closes the earlier plan's B1.

U1, U2 and U3 touch disjoint files and can run in parallel with A3+A5 and A4.

## 3. Tasks that wait for something

| ID | Task | Ideas | Waits for | Model, effort | Files | Approvals |
| --- | --- | --- | --- | --- | --- | --- |
| U5 | Step rows, detail levels, typed event rows | 1, 12 | A3+A5 merged (same view) | Opus 5.5, high | New `apps/web/src/shell/steps.ts` (pure grouping) + tests, new `StepRows.tsx`, `MissionShell.tsx` transcript block, `useMissionSnapshot.ts` (`since-seq`), styles | None |
| U4 | Status line in the Web, pending row on Send | 2 | U3 merged; after U5 (both edit `MissionShell.tsx`) | Sonnet 5.5, high | `MissionShell.tsx` (`nextStep`), `shell-view/ShellView.tsx` STAGE cell, `board/CalmOverview.tsx`, `NewTask.tsx` (pending row), `api.ts` type, e2e text | None |
| U6 | Pre-run card for risky or long runs, tighten-only permission | 3, 8 | U4 merged (both edit `NewTask.tsx`); DU2 | Opus 5.5, high | `chat-send.ts` (new preview reason), new `RunCard.tsx`, `NewTask.tsx`, tests | None |
| U8 | "Where we left off" card | 5 | U3, U5 merged; A4 for the timeout line | Sonnet 5.5, high | New `ResumeCard.tsx` + per-browser last-seen store (like `historyPrefs.ts`), `MissionShell.tsx` | None |
| U10 | Board view for Missions | 10 | U4 merged | Sonnet 5.5, medium | `MissionHistory.tsx` or the Missions home list, new `MissionBoard.tsx`, styles, e2e | None |
| U9 | Process tree and subagent pills | 4 | Earlier plan's B5 (subtasks in real use); after U3 in version order | Opus 5.5, medium | Task list read (additive `parentTaskId`, `childCount`), `ShellView.tsx`, mission header | None |

Notes:

- **U5.** Grouping rules: pair `tool.started` with `tool.completed` / `tool.failed` by `toolUseId`
  for a duration; fold consecutive calls of the same read-only kind ("Read 4 files · 3 s"); a
  Claude subagent call (`Task` / `Agent` tool) is one row whose nested calls fold under it;
  `test.result`, `verification.result`, `approval.requested`, `limit.hit` and `file.changed`
  get typed rows with their own counts. Levels: **Summary** (agent messages, approvals and one
  "Used 7 tools · 2 min" line), **Normal** (one row per step, past tense, chevron for detail),
  **Verbose** (every event, today's view). The choice is stored per browser. Pending approvals
  always show, whatever the level. Command text shows only in Verbose and in an expanded row, as
  today, inside the authenticated session.
- **U4.** The Web shows U3's `status.text` wherever it now prints `NEXT_STEP` or the bare stage,
  and falls back to today's words on an older plane. On Send, a pending row ("Sent · choosing an
  agent…") appears at once and becomes the mission row when the plane answers, or shows the
  refusal reason in place. The row is local until the plane answers; it never claims a start.
- **U6.** The card shows only plane answers: agent and model, permission mode, budget cap (or "no
  cap"), run limit (`maxRuntimeMs`), duration and spend ranges from the estimate, the verification
  checks configured for the repository and the task's constraints as "what counts as done", and
  what the agent must ask you before, in the words of its permission mode and the tool floors
  (`tool-floors.ts`), never a promise the plane can't enforce. Edit means a
  composition override: tighten permission (read-only or ask-on-escalation), set a budget cap, pick
  another eligible agent. The plane refuses a loosening, and the card says so. Buttons: **Run**,
  **Edit**, **Cancel mission** ("I'll do it myself"). No list of planned steps: the plane has none
  before a run.
- **U8.** Shown when the mission was last opened in this browser more than 30 minutes ago and
  something changed since. Lines: what you asked, decisions taken, where it stands (U3's status),
  cost so far (the budget read), and what happens if you don't answer (A4's approval timeout or the
  wait's next check). Each missing fact reads "not recorded".
- **U9.** Children indent under their parent on Processes like `ps f`, with a child count on the
  parent row. Pills over the mission header: one per subtask and per parallel session, each with a
  live status dot. It needs one additive list field; take the API version after U3's.

## 4. What is rejected, and why

- **Agent-defined UI (idea 12 as written).** If the agent can return a component with buttons, a
  prompt-injected tool result can draw something that looks like an approval or a confirm. The
  only approve control in this product is the plane's approval record (`approval.requested`),
  answered through the authenticated approval route. Cards are rendered by the Web from event types
  the plane defines, and none of them carries an action.
- **Loosening autonomy from the Web (idea 8, "acts alone").** The approval mode is a ceiling set
  in the workspace config and by the risk table; the composer never loosens it to make a route
  work, and agents never approve for the user. A Web control may only tighten a single mission.
  Raising an agent's default stays a config change itay makes on the box, where it is reviewed.
  The Agents page may show each agent's effective modes read-only; that can be a small follow-up
  once a read for the workspace policy exists.

## 5. Overlaps with work in flight

- **A1, Codex quota (merged as #514).** No shared files. U3's "retrying at 14:05" uses the
  existing wait and blocker facts, which now include Codex readings, with no change here.
- **A3+A5, notifier link and limit tests (running).** A3 edits `routes.ts` and focuses the approval
  card in `MissionShell.tsx`. U5, U4 and U8 all edit `MissionShell.tsx` and start only after A3+A5
  merges, in the order U5, U4, U8.
- **A4, pause run clock on approvals (can start now that A1 merged).** Session runner and orchestrator. No
  shared files; U8's "if you don't answer" line reads A4's approval timeout, so U8 ships without
  that line if A4 is not merged yet.
- **Earlier plan B1 to B5 (after chat Phase 1, which has merged).** U3 replaces B1. B2 ("then
  run" in the composer) and U6 both edit `NewTask.tsx`: run them one after the other. U9 waits for
  B5. B4 (diff viewer) is a prerequisite for deferred idea 11.
- **API versions.** U3 takes 2.43 unless a B task merges first; each later task takes the next
  number in merge order. Only U3 and U9 change the API.
- **Third ideas plan (PR #515, merged, `docs/agentic-os-ideas-3-plan.md`).** Two overlaps.
  Its **C4** (a mission strip with approvals, a token receipt and the context line, in
  `ChatThread.tsx` and `MissionShell.tsx`, after A3+A5) shares the mission view with U5, U4 and U8.
  Recommended order in that file: U5, then C4, then U4, then U8, each rebasing on the last. If itay
  prefers one task, C4's strip can ride on U4. Its **C3** (a per-browser "finished, not seen" dot
  and count on the Missions rail, in `historyPrefs.ts`, `MissionHistory.tsx`, `WorkspaceFrame.tsx`)
  is close to U2. U2 wires only in `NeedsYouBadge.tsx` so the two stay disjoint; whether the icon
  badge also counts "finished, not seen" is DU7. Rule both plans share: whichever task itay
  approves first owns a shared file, and the other rebases.
- **Collision table for the named hot spots.**

| File or area | Running now | Tasks here that touch it |
| --- | --- | --- |
| Missions composer (`NewTask.tsx`, `chat-send.ts`) | none | U4, U6 (one after the other), earlier B2 |
| `MissionShell.tsx` mission view | A3 (#517) | U5, U4, U8 (after A3); #515's C4 |
| Rail (`WorkspaceFrame.tsx`, `historyPrefs.ts`) | none | none here (U2 stays in `NeedsYouBadge.tsx`); #515's C3 |
| `shell-view/ShellView.tsx` Processes | none | U4, U9 |
| `apps/notifier` | A3+A5 | none |
| `codex-app-server-runtime.ts` | A4 (A1 merged) | none |
| `tokens.css` and global styles | none | U1 only |

## 6. Decisions for itay

- **DU1.** Approve the order: U1, U2, U3 now in parallel; then U5 (after A3+A5), #515's C4 if
  approved, U4, U6, U8, U10; U9 after B5. Recommended: yes.
- **DU2.** When the pre-run card appears instead of a direct start. Recommended: intent risk
  `high`, permission `auto-approve`, the agent lane, or an estimated typical duration over 30
  minutes. Everything else keeps today's direct Send.
- **DU3.** The dial's "plans and waits" level has no provider-neutral mode (only Claude has a plan
  permission mode). Recommended: drop it; offer read-only and ask-on-escalation per mission.
- **DU4.** Side chat (idea 9). Recommended: later, after chat Phase 2, as a read-only aside mission
  outside the thread that says up front that it uses a run.
- **DU5.** Default detail level. Recommended: Normal on desktop, Summary on phone widths.
- **DU6.** On iPhone, the home screen badge works only after notification permission. Recommended:
  don't prompt for it now; ask once when Web Push is built.
- **DU7.** Should the app icon badge count only missions that need you, or also finished missions
  you haven't seen (#515's C3)? Recommended: needs-you only, so the badge always means "act".
