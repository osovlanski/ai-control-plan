# Standalone Shell · bounded first step

2026-09-18. Design reviewed against the source and preservation commit `64bd08d`;
this is not a claim of stakeholder acceptance of the future backend slices.

## One product, two modes

Shell is focused conversation and execution. Operator is system-wide supervision
and configuration. Both read the same kernel tasks, sessions, events, routing
decisions and approvals through `api.ts`. Orbit is a shared process visualization,
not a lifecycle authority. Harness owns execution/recovery mechanisms under kernel
policy. Cockpit owns durable memory, installed tooling, global configuration and
external-session monitoring under its accepted Spec E ownership record (`a45a750`).
Sirius is an optional integration described in [its specification](../sirius-integration.md).

Use `#/shell` and `#/shell/:taskId`: the existing router uses hash destinations,
including `#/missions/:taskId`, so these links work with the same static server,
authentication bootstrap and browser history without new server rewrite rules.
Since N1 (2026-12-15) the shell is the rail's first destination, **Missions**, and the
home screen: a bare URL, `#/` and `#/missions` open it, while `#/missions/:taskId`
stays the mission's detail page (the MCP and the notifier send that link). The rail
holds five destinations, Missions, Apps, Overview, Agents and Settings, on desktop and on
phones (no More menu). On phones it is a bar at the foot of the screen (2026-12-27): a page and
whatever sticks to its foot end above it (`--bar` in `navigation.css`), and a sheet covers it
([pictures](assets/phone-menu/README.md)). Memory, Routing, Traces, Tools and About keep their URLs and
are reached from Settings and Spotlight; Sign out (remote mode) is on Settings. There
is no separate Shell/Operator mode switch. Shell keeps its mission evidence links. Mode selection is presentation,
never a second workspace or API origin.
Since N2 (2026-12-15) Missions is the only place a mission is written: the Overview has no
composer, and its header switch **Orbit | Processes** (one per-browser preference,
`agentic-os.overview-mode`) replaces the old topbar Orbit|Shell toggle. A browser that saved the
earlier Summary or Map view opens on Orbit.
Since Glass PR 8 (2026-12-26) **Processes** is one tube of light for each mission, from when it began to now:
green while a run went on, blue while it waited, amber from the moment it needs you, with a bead for how it is or
how it ended. The title says what needs you. A row also has the last run's checks in words, where any ran, and says
when a running agent's memory is nearly full. The command line starts with the repository a new mission works in. The
chosen mission is on a glass panel with its log, checks, files and context and one button for each thing you can
do. **Show numbers** swaps the tubes for the table of twelve columns. The keys and the command line are the same.
Since Glass PR 3 (2026-12-26) the Missions home says **one thing**: a sentence ("One thing
needs you.", "Two new results.", "All clear.") and at most one card. A mission that waits on
you comes first, and its request is answered on the card, through the conversation's own
approval card; "Then: …" shows the one after it. With nothing waiting, the card is the newest
answer you have not opened, with **Open mission** and **Got it** (marks it seen). It sorts the
read Missions already holds by the plane's task stage, like the top-bar badge, and reads one
mission, the one it shows. While the read is pending or failed the sentence says that, never
"All clear". Since 2026-12-29 the box to write in runs across the foot of the page, and the glass globe,
one still picture, rises behind it.
Pictures: [Processes](assets/processes/README.md).

Since API 2.78 a pull request that waits for itay's click on GitHub is counted there too, after the missions: its picture (press it for
all of it), why the merge rule left it, and the way to GitHub. It is merged there and never here. When GitHub could not be read, the
home does not say "All clear.", and an old read says how old it is. [Pictures](assets/waiting-pulls/waiting-desktop.png).

**Details in the Overview.** Under the Orbit, and under **Inspect** in Processes, the chosen mission has one glass card
(`board/Inspector.tsx`): its bead and state, and the same lines as How it got here, for every agent (`shell/mission-how.ts` reads
both). A mission that waits says why in one sentence, with **Run now**, **In 10 minutes** and **Cancel mission** beside it. What the
plane recorded (`board/MissionRecord.tsx`: runs, the decision, the context, the schedule, the limits, every id) is folded under
**The whole record**. Once opened it stays open for every mission, in that browser. Pictures:
[overview-details](assets/overview-details/README.md).

**All missions**, at the start of the top bar, opens the history: a column between the rail and
the page over the full height, which also holds Conversations, Ideas and Scheduled. Ideas and
Scheduled are short lists there, and what you pick opens in the main area
(`#/missions/board/ideas/:id`, `#/missions/board/scheduled/:id`). The column starts closed on the
home and open beside a mission, and each stays the way you left it in this browser
(`agentic-os.mission-history-panel.v1`). At 760px and under it is a sheet over the page that
Escape, or going somewhere, puts away.

Since 2026-12-29 the column has a search and a foot with three words. **Find a mission** takes words in any order from the goal, or
the ID, and searches Done when that is open. **Select** turns the rows into tick boxes, and a mission that runs or waits for you
has none. **Clean up** is the same with the old ones already ticked: a month and older, or never started and cancelled, never a
pinned one, so you see what goes before it goes. **Done** opens what you marked done in place of the list, and gives missions back.
Since API 2.79 the plane keeps pins, Done, Later and what was opened, so every device shows one list. A browser that had its own
list offers once to bring it over; it joins and never removes, and the browser's copy goes only after the plane has it. A change
that was not saved goes back and says so. Nothing here deletes or changes a mission. [Pictures](assets/missions-menu/README.md).

**Later** and **Done** are on the rows and on the card of the home, with the same Later on a waiting pull request. Later asks when:
this evening, tomorrow morning, next week or a time you pick, all in Israel time. What is put off folds away under **Later** at the
bottom of the list and is not counted in the top bar, on the home or in phone notices. Three things bring it back: its time, a question or
failure it did not have when it was put off, and your own press. One that came back by itself is marked as new until you open it.

The small globe beside it is the way home. The bar over the conversation holds the goal, the state (nothing once it is done) and a link to Open all.

Since Glass PR 7 (2026-12-26) **Mission ideas** is three rows of glass drops, one drop for each idea. An idea
is small and frosted at first, clearer while it needs clarification, and large, clear and lit when it is ready
to plan. A phone starts with what is ready. The name of a row shows only that row, and the search reads the title, the
goal, "Done when" and the open question. A drop opens one panel: the goal, the open question, "Done when", the
missions that came from it, Edit, the reference, and the revision with the id that `aos ideas` takes. One press
moves the idea a stage closer, as a normal save at the revision you see; a ready one offers "Start a mission",
which fills the Missions draft and starts nothing. New idea and Edit are a dialog that asks before it drops
what you wrote.
Pictures: [Mission ideas](assets/mission-ideas/README.md).

Since Glass PR 4 (2026-12-26) **Agents** is one glass vessel for each agent and one panel for the
chosen one. A vessel is filled by what the agent's tightest limit has left, from the plane's newest
reading of each window (`quotaObservations` on `GET /api/assistants`); the other windows are marks on
the glass. The panel has a bar for every window with when it fills up again and when it was read, the
four checks (installed, signed in, tested, routing), and every action: Test, Sync, the routing switch
and **Models and details**, which holds the lifecycle, the test table and the manifest facts. An agent
with no reading has frosted glass with a question mark, and the panel says why nobody knows. A window
that filled up again after its reading loses its number: a reset is not a reading. The page's sentence
("Claude Code has the most room.") compares only ready agents with a reading from the last 15 minutes,
and a failed read says so instead. **Models** and **Lab** are tabs beside it. Model prices that wait for
approval show on Agents and on Models. **Add an agent** is a dialog with four steps and still writes nothing.

Since Glass PR 5 (2026-12-26) **Scheduled** is one day as a glass clock: noon on top, midnight below,
clockwise, with a line for now. Each bead is a run, in the colour of what its mission did, and a clear
one is still planned. The plane names every instant (`GET /api/schedules/runs`, API 2.66, seven days cut
at midnight in the reader's zone), so the page holds no schedule rule. Pressing a bead picks its schedule
for the panel: cadence, zone when it is not the reader's, the last seven runs, **Open last run**, and
**History** with the overlap rule and the cron text. Runs within 45 minutes share one bead with a number,
which goes through them press by press; identical copies are one run with a count. A schedule with more than
12 runs on a day is drawn as dots and has one row in the list. The week's strip picks the day. **Autopilot**
(its windows are arcs inside the ring), **Recent runs** and **Paused** open in the panel's place. If the
week cannot be read the page says so and still lists the next runs. It reads three routes a minute and
writes nothing.

Since Glass PR 6 (2026-12-26) **Apps** is a glass tile for each app that Cockpit installed and one panel for
the chosen one: its switch, whether missions can use it now, five rings for how far it can reach (reads,
writes on this computer, changes things outside, sends, spends, all from its manifest's effects), its tools,
the agents that can run it, and its version with whether it is pinned. The words under a tile name the
furthest thing it can do. An effect the page does not know is named and never called local. The switch asks
Cockpit through the plane as before, and the page shows what the plane reads back.
Since 2026-12-29 a line under the headline says what an app is here: a specialist that a mission calls on, with Claude Code
doing the work. The name stays Apps ([picture](assets/apps-settings/README.md)).
**Settings** is glass cards: the colour themes as globes, the workspace with its repositories, the agents in
the same glasses as on their own page, the scheduler with the next run, and the pages off the rail. Sign out
(remote mode) is in the account menu only. It reads each of these once, when it opens, and writes only the theme, in this browser.

**About** shows one thing at a time: the four layers as sheets of glass with the chosen one's parts beside
them, the five steps of a mission as one globe that clears on the way, or one job done three ways, in one tool,
in two by hand and here, with every stop that needs you as an amber bead.
Under that, Operator, Composer, Kernel, Harness, Autopilot and what is around them, each next to the way by hand. Each part says whether it is on in
this workspace. That is read from the plane once, when the page opens, wherever the plane serves it
(`about-layers.ts`), and a read that failed is shown as one. Pictures: [About](assets/about/README.md).

## Presentation and truth

| Surface | First step | Later boundary |
| --- | --- | --- |
| History | Existing tasks: what needs you and what runs first, then by day, then those never started. A finished row is its title alone; task IDs are not shown. Search runs over the list that the board already read | Pagination/search API when scale warrants it |
| Transcript | Persisted goal, readable normalized events, session ownership and timestamps; bounded recent window with full evidence link; flag-gated follow-ups read back from the input ledger with their delivery state | Attachments and a delivery receipt per provider turn |
| Updates | Existing authenticated SSE invalidates canonical reads; periodic reconciliation and reconnect refresh | Resumable event cursor and heartbeat protocol |
| Composer | Shared goal form, automatic routing, preview then start; persistent draft within mounted mode; flag-gated session-addressed send reusing one client message id | Attachments; a finished conversation experience |
| Context | Allowlisted repository path, constraints, routing profile in disclosure | Attachments, memory recall and tool selection explicitly future |
| Approvals | Same durable pending approvals and task approval command as Operator | Provider acknowledgement exposed separately from recorded decision |
| Commands | Link to existing mission controls, which gate stop/continue/retry/reroute/schedule/context actions by real state | No new unsupported command handlers |
| Identity | Assistant from run, requested selector separate from observed model evidence | Never infer model from assistant brand |
| Pressure | Existing context observation and quota/wait evidence | No invented context percentages or quota balance |
| Orbit | On the Overview only. A mission here says its own state in words | See [orbital-operator.md](orbital-operator.md) |
| Memory/traces | Links to existing mission evidence and Memory destination | No second memory or transcript store |

**Answer first.** The conversation is the request, the work in chapters, one line and the answer.
A short first sentence of the answer is set large, and no word is left out. The line says what
the agent does now ("Editing chat-turn.ts… 41 s"), then what it came to ("Done · 48 seconds"),
with the agent, its model and its effort.

**A DIY plan.** When the DIY app made a plan, the answer ends with one glass card (`shell/ProjectPlan.tsx`): its name and what
the materials cost, the materials with their prices, and the steps as numbered beads on a thread. Side by side where there is
room, one under the other on a phone. A list longer than seven shows six and folds the rest. Pictures:
[diy-plan](assets/diy-plan/README.md).

**Chapters.** What the agent read, changed, ran, checked and asked, each behind one glass sign
with a count. `shell/chapters.ts` groups the recorded steps by their kind. No model sums anything
up. **Asked** says beside each request how it was answered (approved, denied, always allowed, by your
rule, or in your own words), from the plane's `approvalAnswers` (API 2.81) and never as a guess. One chapter is
open at a time: the one being worked on, or what went wrong after a failure. All are folded when
the mission finished or waits for you. The request itself is never inside a chapter. Its card
stays in its place with the whole command and reason, and "Needs you" leads to it. A mission that
used no tool has no chapters. Earlier missions in the same chat are folded to one line.

**Your decision.** A mission that finished but whose checks did not pass comes back to you. The last thing in its
chat is one card (`shell/DecisionCard.tsx`): why, what the agent said, **Accept**, and a box to ask for a fix.
Accept finishes the mission and keeps that it was taken with checks that did not pass; the checks stay as they were.
A fix goes back to the same work: a new session in the same worktree, with the same agent while it is free, told what
you wrote and which checks failed. It goes through the scheduler and uses quota. Every other pause says why it stopped
and gives the one step that moves it on, and never Accept, because there is no result to take
(`shell/mission-decision.ts`). "You can write again when the agent finishes" is said only while an agent works.
Pictures: [mission-decision](assets/mission-decision/README.md).

**Two results.** A mission you ran as a comparison or a race ends with a choice (`shell/ComparedResults.tsx`). Each result has
its own card with the same lines in the same order: the model, how long, how the checks went, what changed and what it used,
then its answer and its files. One line above says what sets them apart, and says nothing about what is alike or was not
recorded. **Keep Codex's result** is in the card it speaks of. The kept one is merged into the mission's branch, and the other
stays on its own branch. From then on the page tells the kept one: its answer, its checks and its agent, and the comparison
stands in the Changes tile. A mission that one agent took over from another has two runs and no choice, so it shows none of this.
Pictures: [compared-results](assets/compared-results/README.md).

**Before a mission starts.** A preview is one glass card, the same for every agent: who would run it and on which model, a vessel
with what is left of its limit, and **Start**. Two rows are folded under it. **Choose another agent** lists everyone the plane looked
at, with what each has left or why it can't take the mission, in plain words (`cantRun` in `launch-choice.ts`); several at once, as a
comparison or a race, is there too. **How it was put together** says why this agent and this model, and which skills and tools are
added; the rule, the plane's own reasons and the six stages with their digests are in **The whole record** inside it. When nobody can
take the mission, the list of reasons is open. Pictures: [before-a-start](assets/before-a-start/README.md).

**Open all** (`#/missions/:taskId`, where the notifier's and the MCP's links lead) holds everything: a waiting request
first, the answer, every step in its exact order as one glass tube with a piece as long as the step took, every chapter
open, and six tiles with the numbers, the raw log, the checks, the routing and the setup. The tiles are closed until pressed.

Above the tiles stands what has to be known now, in the look and the words of the chat. The state is the chat's ("Waiting",
"Approval required"), never the plane's code. A mission that waits says why and when it goes on, in one sentence for every kind
of wait (`waitLine` in `orbital.ts`): a limit and whose it is, a time, another mission with a link to it, a free place to run.
**Run now** is beside that sentence, and what the scheduler recorded is folded under it. What the plane says while the page is
open, such as a handover, is one line with the agents' names. A mission that stopped has the same reason and the same step as in
its chat.

A mission in parts is a thread of glass: a plan shows what each part does and who would do it, and a part that exists has a bead in
the colour of its state, as in the Orbit. The mission's state then reads "In parts", with how many are done. Why each agent was
chosen is folded as **Why these agents**. A part that was held says so in its own place, with **Start it anyway**. Pictures:
[mission-parts-and-waits](assets/mission-parts-and-waits/README.md).

What opens under a tile (`MissionPanels.tsx`) says first what a person asks, in the words of the chat and with the same lines for
every agent: where the time went, the files by name and what is still to do, what each check said and what a reviewer wants
changed, the tokens and what each limit had left, who worked on it and why, the repository and what was added to the agent. The
record is under it, one closed row for each part, and nothing in it is left out: the log and the scheduling history, the runs with
their ids, states and audit, each run's numbers, the context and the limit checks, the full estimate, how the agent was chosen,
where each run started from, and how its skills and tools were put together. A closed row reads nothing from the plane until it
is opened. Pictures: [open-all-tiles](assets/open-all-tiles/README.md).

**Show steps** opens the steps in
place: thinking, files read, code changed and commands with their output. The newest code is
open by itself while the agent works, and the steps fold when it finishes. **How it got here**, under the steps, opens
one glass panel beside the chat, or a sheet from the bottom on a narrow screen. It has the same few lines for every
agent: who worked on it, the model and why, how long, how the checks went, what it used and what the agent had left of
its limit. A failure stands first, and each check that did not pass has its own words. What nobody recorded has no
line: a model that was only asked for says so, and is never told as the one that ran. The log, the ids, the routing, the
context and the limit checks are in **Open all**. Only
what the person has to know stays in the chat: an approval, a failure, a limit or a wait, and a
line saying that one agent took over from another. What waits for
your answer is the last thing in the chat, under your request and right above the composer. The goal shown is the recorded goal, not
provider-confirmed delivery.
New mission is not a claim to clear an existing provider session. A successful
start request is not a message-delivery acknowledgement. A lost create response
is currently ambiguous; inspect history before retrying. Do not manufacture a
delivery badge.

While `sessionInput.enabled` is false — the default — there is no Send button
for arbitrary follow-ups: one grey line under the transcript says replying is
not available yet and points to Open all, and no input,
no transcript entry, no ledger read and no delivery wording exist at all. The
same single line replaces the input when the capability is on but the mission
has no live session.

With it on, each follow-up is rendered from the plane's own ledger rather than
from what the browser remembers sending, so a reload, a second tab and a
scheduler-owned redelivery agree. The wording never runs ahead of the plane:
`queued` is "recorded · waiting to send", an unknown outcome is never "sent",
and provider receipt is claimed only where one was recorded.
`manual_recovery_required` is named as itself — **delivery unresolved · needs
manual recovery** — with the tone reserved for "a person is needed", because
the plane has decided it will not resend and that is a fact to act on, not a
softer kind of pending. Retry and cancel are offered only where the plane
accepts them, so no button returns a 409.

Shared code: task discovery hook, mission snapshot hook, `MissionConversation`
(compact in Operator, expanded in Shell), `NewTask`, `OrbitalField`, execution and
model identity helpers. Hooks are transient read projections; no new persistence,
localStorage transcript, Shell message table, session IDs or routing implementation.
Unavailable reads are visibly labelled; stale snapshots never imply live execution.
SSE is a refresh hint, not a second event ledger; replacement reads prevent duplicate
append on reconnect. Approval state still comes from durable session records.

## Interaction and accessibility

History is a labelled navigation list; current mission uses `aria-current`. Route
changes focus main. Native links/buttons/disclosures provide keyboard operation;
Ctrl/Cmd+Enter previews a goal, Enter stays a newline. Inputs have unique IDs even
when the Operator draft is retained. Do not steal focus when events arrive or
force scroll while reading history; opening a mission scrolls to its answer once. Long IDs, goal text and summaries wrap.
Desktop has history beside the primary transcript and a composer at the bottom
of the conversation; on a narrow screen the page takes the whole width and history
opens over it from **All missions**. Opening it moves the focus to its Close button, and
closing gives it back. The composer is as wide as the page on the home. In a mission it shares one frame (1036 px at most) with the title, your
words, the chapters and the cards, and an answer keeps lines of 780 px at most. It has the text on top and one row under it: options (+),
the repository, the routing, dictation and Send. **Preview routing** appears once there is
text, and the keyboard help is the last line of the options.
The sticky composer must not obscure focused controls. Reuse reduced-motion CSS;
no streaming typewriter, animated text or new motion requirement.

## Acceptance and next slices

Preservation evidence: [canonical record](agentic-os-ui-v3.md) and
[22 screenshots](assets/shell-review/README.md). Standalone implementation evidence
is recorded separately — [14 captures](assets/standalone-shell/README.md) and the
2026-09-19 acceptance section of the canonical record — so the preserved Operator
baseline remains auditable.

1. **Durable conversational input**: the disabled-by-default backend slice of the
   [contract plan](../contracts/session-input.md) — one deterministic adapter plus
   restart and ambiguous-delivery tests — is implemented and recorded in
   [its implementation record](../agentic-os-session-input.md), and the first live
   adapters (Claude Code, then Codex) are implemented on top of it.
2. **Transcript delivery UI**: done for both modes — per-message delivery state
   in the Shell transcript and a cross-session Delivery recovery section in
   Traces, over `/api/inputs/unresolved`. Evidence:
   [3 captures](assets/session-input-delivery/). Remaining: nothing new is
   surfaced for a provider turn's own delivery, and attachments stay future.
3. **Sirius proof**: accept ownership/API seam first, then manifest, isolation,
   deterministic execution, trace/cancel/approval/restart conformance. No live
   capability claim before all safety gates pass.
4. **Authenticated remote mode**: browser identity, origin policy, session expiry,
   TLS, workspace authorization and resumable events. Private preview first.
5. **Execution-worker protocol**: fenced leases, durable dispatch and recovery,
   then evaluate moving the control plane. See [deployment ADR](../adr/agentic-os-deployment.md).

Full provider text delivery, Sirius execution, production hosting, attachments,
durable-memory editing and replacing all external assistant chats are deferred.
This slice makes the route and shared presentation concrete without claiming
those capabilities exist.

A finished mission that changed files offers **Open a pull request** under its answer (API 2.82, off until pressed, and only
where the plane may push). From then on a track of five points stands there: Opened, Checks, Fixing, Your turn, Merged,
with one sentence for what happens now, the way to GitHub when it is your turn, and **Stop following**. While a failed check is
being fixed it says which try runs (one of three); each try is a further turn of the same chat, and the track shows under it too. The page reads what
the plane wrote down (`FollowTrack.tsx`, `follow.ts`): every 30 seconds while it is followed, every five minutes otherwise.
It is merged on GitHub, never here. A session without `commands.write` sees the track and no buttons.
While it is your turn the mission is also in **Needs you** on Home, in the list and in the top bar, with the way to GitHub.
