# Third ideas round checked against the repo (PROPOSED)

Status: **PROPOSED, plan only (2026-12-16).** Nothing here is built. Written in a cloud container
from `main` at `e4392b5` (after chat Phase 1 #510, A2 #511, A6 #512 and the PWA #513 merged) and the
project notes. No OCI host was read; anything about the live box is marked **unverified**.

Input: a third ideas doc ("Agentic OS: third inspiration round", 2026-12-16) with 21 ideas taken from
GitHub READMEs, Reddit threads, YouTube descriptions and three newsletters, each with a source, an
effort and a type. It was written without repository access and filtered against the first two
docs (external ideas, `docs/agentic-os-external-ideas-plan.md`; design and UX ideas, planned in a
separate thread). This document checks each idea against the code and the work in flight, then
proposes tasks and an order for itay to approve.

## 0. Summary

- **The top idea already exists.** Switching to the other agent on a limit, with a short handoff
  note, is `failoverTask` plus the K11 `HandoffEnvelope` (objective, completed actions, outstanding
  steps, decisions, changed files). It cannot help on the secure lane today because only Claude can
  launch as the agent user, so there is nothing to switch to. The rest is chat Phase 4 (shared
  conversation log in the envelope), Phase 5 (visible failover cards) and the OpenAI-terms check
  (D6). Choosing *which* agent is router and Provider Lab work, which moved to the other project on
  2026-12-13. **Flagged, not planned.**
- **Stuck-run detection is half built and dormant.** `timeoutGuard` already has an `idleMs` branch
  (`apps/api/src/modules/harness/guards.ts`), but `control-plane-bridge.ts` only ever sets `hardMs`,
  so it never fires. Nothing detects a repeated command or a tool that runs for a long time. This
  touches the same guards as A4 (approval waits pause the run clock), so it goes after A4.
- **The cache-heat indicator fits less than it looks.** A Missions follow-up is a new mission that
  starts a fresh session from a digest (`conversations.ts`), not a resume, so there is no cold cache
  to warn about in plane chat today. It becomes real only when live follow-ups (chat Phase 2) are on.
  The cheap part, showing each mission's cache-read share, is folded into C4.
- **One source of rules for both agents already exists in Cockpit.** The Context view compiles one
  instruction source into `CLAUDE.md`, `AGENTS.md` and Copilot targets and marks drifted targets
  "outdated". No plane task.
- **Live steering is chat Phase 2** (session input, waits on its box probe). No new task.
- **Two ideas are rejected as written**: a terminal inside the web UI (19) and an agent that builds
  its own UI tabs (21). Section 4 says why.
- **Three tasks can start now** on files no running thread touches (C1, C3, C6). Two wait on running
  threads (C4 after A3+A5, C2 after A4), one waits on A1 plus an owner decision (C7), and one needs a
  design first (C8).

Verdict for this document: **SKIP** (docs only, no runtime surface).

## 1. Idea by idea

| # | Idea | What exists on `main` | Gap | Overlap | Recommendation |
| --- | --- | --- | --- | --- | --- |
| 1 | Switch to the other agent on a limit, with a handoff note | `orchestrator.failoverTask`: checkpoint, cooldown with `resetsAt`, route with the source excluded, recompose, `HANDING_OFF`, start from the checkpoint. The successor gets a `HandoffEnvelope` (`packages/core/src/execution.ts`) rendered by `apps/api/src/render/handoff.ts`. `config.failover.auto: true` on the personal box (**unverified**). | On the agent lane only Claude can launch, so failover has no target and the task parks. The envelope does not carry the conversation the user saw. | Chat Phase 4 (log into the envelope), Phase 5 (cards), D6 (Codex as agent user). Router choice = other project. A5 (running) proves what a limit does to owner and `@mention` tasks. | **Flag, do not plan.** Send the "which agent" part to the IO V2 / Provider Lab project (D3). Wait for A5's result. |
| 2 | Spot a stuck agent (same command repeated, long silence, long tool) and give it a "wake me" tool | `timeoutGuard` has `idleMs`, never set. `hardMs` is the only enforced bound. Events carry `tool.started` / `tool.completed` with redacted payloads. | No silence detection, no repeat detection, no long-tool notice. No kernel-side wait tool for an agent. | A4 edits the same guard and session runner (approval waits must not count as silence). Notifier (A3+A5) owns needs-you pushes. | **Build** C2 after A4 merges: flag first, cancel only by opt-in config. The "wake me" tool is a separate design (defer). |
| 3 | Cache-heat indicator per conversation | Claude usage records cache creation and cache reads (`packages/adapters/src/claude.ts`); provenance usage has `cacheReadShare`. | Plane follow-ups start fresh sessions, so a countdown has nothing to count for now. Itay's own Claude Code sessions are not plane runs. | Chat Phase 2 (live follow-ups would make it real). Design-ideas thread (mission header). | **Defer the countdown** until Phase 2 is enabled. Show cache-read share per mission inside C4. |
| 4 | "Said vs did" check of the final summary against the diff | Checkpoints store `git_ref` and `diff_stat`; the envelope lists `changedFiles`; the agent's last `message` event is its final summary (`conversations.ts`). Verification coordinator and criterion ledger (G2) check acceptance, not the summary. | No comparison. No flag for edited or deleted tests, added skip markers, or files changed but never mentioned. | First plan's B4 (guarded diff route) and B5 (G4 review subtask). | **Build** C1, LLM-free. C1 writes the guarded diff helper that B4 then reuses. |
| 5 | Cheap lane for work that can wait (batch API, cheaper model, after reset) | "After reset" exists: `parkQuota`, quota waits, qcq-05 act-on-recommendation. Effort cohorts (P1-5), K13 model selection. | Batch API means metered API billing, not the subscriptions the plane runs on. Cheaper-model choice is routing. | Router and Provider Lab = other project. | **Hand to the other project** (D3). |
| 6 | "Finished, not seen" state, quiet until needed | The notifier pushes only `needs-you` stages, once per rule. Missions history has per-browser pin and archive (`historyPrefs.ts`). | No mark for a mission that finished since you last opened it. | Design-ideas thread: app icon badge (PWA) and quiet shell. | **Build** C3, web only, per-browser like pin and archive. |
| 7 | File-collision alerts and scope locks between Claude and Codex | Every task runs in its own worktree (`apps/api/src/repo/`). Backlog items declare `files` (`docs/progress/backlog.schema.json`). Autopilot runs one item per window. | Nothing compares the files two live tasks change on the same repository, and nothing checks a task against its declared files. | C1 computes the changed-file list this needs. | **Fold the declared-scope check into C1.** Cross-task overlap warning: later, after C1, if two live tasks on one repo becomes common (today it is rare: one heavy job at a time on a 1-CPU box). |
| 8 | Event triggers in Scheduled (CI failed, PR opened or commented, another agent finished) | K5 cron schedules with overlap and catch-up; K4 dependency waits cover "after another task". Task links to GitHub issues and PRs (tlm-02b). No webhook ingestion. | GitHub-event triggers. | Scheduled tab (read-only, #507). Public webhooks are ruled out (no public exposure; #373 stays local). | **Design first** (C8): polling with the existing read-only GitHub access, never a public endpoint. Decision D2. |
| 9 | Weekly quota forecast, cost per task, daily budget for automatic runs | Cost and tokens per task in provenance usage and estimates (qcq-01..03). Per-task budget (`composer.policy.budget`). Autopilot `maxItems` per window. K3 stores `seven_day` buckets in `quota_snapshots` when the probe is on (off by default). | No forecast. No cap on how many user schedules fire per day (the 17 duplicate "nightly retro" schedules on 2026-12-10 show the risk). | A1 (Codex quota, running). First plan's D2 (turn on the K3 probe). | **Build** C6 (daily cap on scheduled runs) now. **Build** C7 (weekly forecast) after A1 merges and the probe is on. Cost per task already exists. |
| 10 | Permission-gates strip at the top of a conversation | Approval events per task; `awaiting-approval` stage; approve-once in Web. | No per-mission summary of what was asked, granted, denied, still pending. | A3 (running) edits the approval card focus; design-ideas thread (status line). | **Build** inside C4 after A3+A5 merges. |
| 11 | Firewall on content agents read; alert when instruction files change | Agent-lane egress allowlist (S1, applied on the box); untrusted-data framing in judge prompts; read-only pass in shadow. | No flag when a run edits `CLAUDE.md`, `AGENTS.md`, `.claude/`, `.codex/` or CI workflows. "Plain-language content rules" would be instruction text, not enforcement. | Cockpit Context view owns the shared instruction source. | **Fold the instruction-file flag into C1.** The content rule is a line itay can add to the Cockpit instruction source (no plane task). |
| 12 | Per-turn receipt and context gauge with compaction marks | K9 context observation: pressure, auto-compaction count, shown in the old shell view's Context tab (`apps/web/src/shell-view/tabs.ts`). Provenance usage per mission. | Not visible in the Missions conversation. | Design-ideas thread (collapsed step lines in the same view). | **Build** inside C4 (receipt line per mission, context line). |
| 13 | Rewind or fork from any message | Checkpoints with `git_ref`; K11 continuation from a checkpoint; restart route. Phase 1 threads are linear. | Start a new thread from a mission's checkpoint; restore files to a checkpoint. | Chat Phase 4 (conversation log). | **Later** (C9), after Phase 4. |
| 14 | Tags in chat: #todo, #decision, #rule | O6 memory proposals with the Cockpit inbox (accept by operator); unstarted missions (ideas). | Parsing tags into those. | Chat Phase 4 (where a #decision would live). | **Later**, after Phase 4. A #rule must go through the O6 proposal inbox, never straight into instructions. |
| 15 | Steer a running task and queue messages | Session input (Claude and Codex app-server) behind `sessionInput.enabled: false`; a message to a finished mission becomes a Phase 1 follow-up. | Enabled on the box. | Chat Phase 2 (needs its read-only box probe). | **Already planned** as Phase 2. No new task. |
| 16 | Files page for everything agents made | `file.changed` events, checkpoint `changedFiles`, publications, provenance links. | A cross-mission list. | C1's diff helper; first plan's B4. | **Later** (C10), after C1 and B4. |
| 17 | One rules source for both agents | Cockpit Context view: one source, compiled to `CLAUDE.md`, `AGENTS.md` and Copilot targets, with an "outdated" state for drift. Plane bundles deliver `CLAUDE.md` / `AGENTS.md` per run (`packages/adapters/src/provisioning.ts`). | None found. | Cockpit. | **Exists.** No task. |
| 18 | Per-worktree CPU, memory and disk on the box, throttle heavy commands | K4b resource pools (`oci-heavy: 1`); agent scopes run with `MemoryMax=1500M`, `TasksMax=256` and a runtime cap (`setup/run-as-agent`). | No per-run resource numbers in the UI. | Host work (reading transient unit cgroups needs the agent boundary). | **Defer.** One heavy job at a time already holds on a 1-CPU box. |
| 19 | Terminal inside the web UI | None. | Everything. | Remote auth (B2). | **Reject.** Section 4. |
| 20 | Database branch per agent | Plane tests use temporary databases; restore drills use copies (064 drill, #428). | Agent repositories here do not run their own databases. | None. | **Defer.** Revisit if a target repository needs a database. |
| 21 | The system builds its own mini-apps and tabs | None. | Everything. | Design-ideas thread (agent-returned UI cards). | **Reject as written.** Section 4. |

## 2. Tasks that can start now

These avoid the files of the running threads: A1 (`codex-app-server-runtime.ts`,
`codex-app-server-protocol.ts`, `quota-probe.ts`, `runtime-catalog.ts`), A3+A5 (`apps/notifier/`,
`apps/web/src/shell/routes.ts`, the approval card, new failover tests), and the guards and session
runner that A4 will edit after A1.

| ID | Task | Ideas | Model, effort | Files | Approvals needed |
| --- | --- | --- | --- | --- | --- |
| C1 | Diff audit: compare a mission's final summary and declared scope with its diff | 4, 7, 11 | Opus 5.5, high | New `apps/api/src/modules/task-diff.ts` (guarded diff read) and `diff-audit.ts`; one read route in `server.ts`; `packages/core` type; tests | None to build. Next API version at merge. |
| C3 | "Finished, not seen" mark in Missions and the rail | 6 | Sonnet 5.5, medium | `apps/web/src/shell/historyPrefs.ts`, `MissionHistory.tsx`, the rail item in `WorkspaceFrame.tsx`, tests, e2e text | None (web only) |
| C6 | Daily cap on scheduled runs | 9 | Opus 5.5, medium | `apps/api/src/modules/schedules.ts`, `apps/api/src/config.ts` (one key and its `*ConfigProblems` check, so A6's `config:check` covers it), schedule tests, `ScheduledMissions.tsx` label for the new outcome | Setting the cap on the box is itay's config step |

Detail per task:

- **C1.** The plane computes, from the mission's base and its latest checkpoint `git_ref`, the
  changed files with status and added lines, through the workspace authority (path inside the
  task's worktree, realpath, size cap, binaries skipped, redaction). It then reports, with no
  language model: test files edited or deleted; skip markers added (`.skip(`, `.only(`, `xit(`,
  `it.todo`, `@pytest.mark.skip`, `t.Skip(`); instruction and policy files touched (`AGENTS.md`,
  `CLAUDE.md`, `.claude/**`, `.codex/**`, `.github/workflows/**`, `package.json` scripts); file mode
  changes; files changed but not named in the final summary; and, when the task has a declared file
  list (backlog `files`), files outside it. A flag is a fact shown to itay, not a verdict: it never
  fails verification or blocks a publication in this slice. Read-only route
  `GET /api/tasks/:id/diff-audit` with `tasks.read`. B4 later reuses `task-diff.ts` for its viewer.
- **C3.** A per-browser `seenAt` per mission, stored next to pin and archive. A mission that reached
  a terminal state after its `seenAt` gets a quiet dot in Missions history and a count on the rail
  item, cleared when opened. It never sends a push and never counts as needs-you. Stays inside the
  remote read budget (#501): it reads the list the web already polls.
- **C6.** A config key such as `schedules.maxFiresPerDay` (absent = no cap, today's behaviour). When a
  cron occurrence would exceed it, the occurrence is recorded with a new outcome (for example
  `skipped-cap`, beside the existing `skipped-disabled` and `skipped-catch-up`) and no task is
  created. Autopilot windows keep their own `maxItems`. The Scheduled tab shows the new outcome in words.

C1, C3 and C6 touch disjoint files and can run in parallel. C1 and C6 each bump
`CONTROL_PLANE_API_VERSION` if they change a contract; take numbers in merge order (the first
plan's B1 to B5 now take numbers the same way, since chat Phase 1 merged as 2.42).

## 3. Tasks that wait

| ID | Task | Ideas | Waits on | Model, effort | Files | Approvals |
| --- | --- | --- | --- | --- | --- | --- |
| C4 | Mission strip in the conversation: approvals asked, granted, denied and pending; a receipt line per mission (time, tokens, cache-read share, files changed); the K9 context line | 10, 12, 3 | A3+A5 merged (approval card focus); check the design-ideas thread's plan for the same view first | Sonnet 5.5, high | `apps/web/src/shell/ChatThread.tsx`, `MissionShell.tsx`, a new small component, tests, e2e | None (web only, existing reads) |
| C2 | Stuck-run detection | 2 | A4 merged (same guards and session runner) | Opus 5.5, high | `harness/guards.ts`, `harness/control-plane-bridge.ts`, session runner notice path, `config.ts`, task-stage rule, tests | Plane redeploy (itay) |
| C7 | Weekly quota forecast on the Agents page | 9 | A1 merged; probe on (first plan's D2) | Sonnet 5.5, medium | Plane read derived from `quota_snapshots` (additive field), `apps/web/src/shell/runtime-registry.ts`, `Agents.tsx` | None to build |
| C8 | Event triggers for Scheduled: design doc only | 8 | itay's D2 below | Opus 5.5, high | New `docs/agentic-os-event-triggers.md` | Decision on GitHub access and polling |
| C9 | Fork a thread from a mission's checkpoint | 13 | Chat Phase 4 | Opus 5.5, high | Later | Later |
| C10 | Files page across missions | 16 | C1 and the first plan's B4 | Sonnet 5.5, high | Later | Later |

Notes:

- **C2.** Three signals, each a notice first: no event for `stallMs` while the run is not waiting on
  an approval (A4 defines that state); the same tool command started `repeatLimit` times with no
  `file.changed` between; one tool running longer than `longToolMs`. The task gets a needs-you rule
  `stalled` (a task-stage contract change: Cockpit vendors task-stage v1, so it lands here first and
  Cockpit re-vendors), which the notifier already announces once per rule. Cancelling stays opt-in
  through the existing `idleMs`, wired from config. Drive with the injected clock: a run silent past
  the limit gets flagged; one waiting on an approval does not.
- **C4.** All data already exists in reads the web makes (task events, provenance usage, K9
  context). No new polling. A cache countdown is out until chat Phase 2 is on.
- **C7.** The plane derives the forecast (linear pace over the current `seven_day` window, with the
  observation age) so the web does not recompute plane state. Never shown without a fresh reading.
- **C8.** The design must answer: which events (CI failed, PR comment, PR opened), polled how often
  on a 1-CPU box, with which credential (read-only, never the publication token's write scope), how
  a comment's text is treated (untrusted data, never instructions), and de-duplication. No public
  webhook endpoint.

## 4. Rejected and deferred

- **Rejected: a terminal in the web UI (19).** A shell on the box behind the private Web link would
  be a second way to act that skips approvals, the agent-user boundary, the repo allowlist and the
  audit trail. One stolen or hijacked owner session would become a root-adjacent shell. The phone
  path stays: approve in Web, do host work over SSH or Remote Control.
- **Rejected as written: the system builds its own tabs (21).** Agent-written code served from the
  plane's origin would run with the owner session, so one bad generation could call
  `commands.write`. If wanted later: a sandboxed artifact on another origin with no plane
  credentials, and that is the design-ideas thread's "agent-returned cards" with a fixed set of card
  types, not free code.
- **Deferred:** the cache countdown (3) until chat Phase 2; per-run resource numbers (18), database
  branches (20), tags (14) and fork (13) until their prerequisites; the agent "wake me" tool (2b),
  which needs its own design (a plane-provided tool that yields the run into a K4 wait).

## 5. Overlaps with work in flight

- **A1, Codex quota (running).** Owns the Codex app-server files and `quota-probe.ts`. C7 waits for
  it. Nothing else here touches those files.
- **A3+A5, notifier link and limit tests (running).** Owns `apps/notifier/`, `routes.ts`, the approval
  card focus and new failover tests. C4 waits for it; C2's new stage rule reaches the notifier
  without a notifier change, but check after it merges. A5's result also decides idea 1's next step.
- **A4, approval waits pause the run clock (after A1).** Owns the guards, the session runner and the
  orchestrator timers. C2 waits for it, because "silent" must exclude "waiting on an approval".
- **First plan's B1 to B5 (unblocked now that Phase 1 merged, none started).** B4 (diff viewer) should
  reuse C1's `task-diff.ts`; run C1 first or have B4 wait. B5 (G4 review subtask) can read C1's
  flags. API version numbers in merge order.
- **Design-ideas thread (planning in parallel).** Its status line and collapsed step lines live in the
  same Missions conversation view as C4, and its app badge overlaps C3's unseen count. Its plan
  (PR #516, `docs/agentic-os-design-ideas-plan.md`) orders `MissionShell.tsx` work as U5 (step
  rows), then C4, then U4 (status line), then U8 (resume card), each rebasing on the last; C4 can
  instead ride on U4 as one task. Its U2 badge wires only `NeedsYouBadge.tsx` and counts needs-you
  only (its DU7), so `WorkspaceFrame.tsx`, `historyPrefs.ts` and `MissionHistory.tsx` stay C3's.
  Whichever task itay approves first owns a shared file.
- **Chat Phase 2 / 4 / 5.** Idea 15 is Phase 2, idea 1's visible part is Phase 5, and the shared
  conversation log for handoffs and tags is Phase 4. Nothing here duplicates them.
- **Other project (IO V2 / Provider Lab).** Idea 1's agent choice and idea 5 go there.

## 6. Decisions for itay

- **D1.** Approve the order: C1, C3 and C6 now in parallel; C4 after A3+A5; C2 after A4; C7 after A1
  and the probe; C8 as a design doc. Recommended: yes.
- **D2.** Event triggers (C8): design them as polling with a read-only GitHub credential, or drop the
  idea. Recommended: design, no public webhook.
- **D3.** Send idea 1's agent-choice part and idea 5 to the IO V2 / Provider Lab project.
  Recommended: yes.
- **D4.** Should C1's flags ever block a publication (for example "test file deleted")? Recommended:
  not in C1; decide after a week of flags on real runs.
