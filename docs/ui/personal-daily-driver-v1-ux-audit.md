# Personal Daily Driver V1 — Web UX audit

**Audit date:** 2026-12-07

**Audited base:** `origin/main` at `5d74449` (includes #352, #367–#378)

**Scope:** desktop and 390 px phone Web UI, fake-provider E2E coverage, and route/workstream ownership. Includes one isolated phone approval usability improvement. No live provider, OCI or production deployment was used.

## Findings

The UI already has a sound daily-work spine: Overview prioritizes the next action, the composer previews before starting, mission approvals are explicit, and diagnostics are disclosed on demand. Existing Playwright coverage exercises responsive states, fake runs, approvals, route focus, keyboard controls and reduced motion. This audit does not recommend a visual redesign.

The main remaining friction is discoverability and depth, especially after a mission starts:

1. **P1 — Continuing an earlier mission is not a supported default action.** The “Follow-up to this mission” composer is disabled unless the optional session-input capability is enabled. The screen explains that session-addressed delivery is unavailable, but a user who returns to a completed mission has no direct conversational continuation action. `Restart` is a recovery action gated on a recorded `resume_offered` event; it is not a general continuation.
2. **P1 — Results and verification are split across destinations.** The Missions conversation exposes the transcript and a “Mission, routing & traces” link. Full verification is under Task Detail’s **Sessions** tab, after selecting a session. This is honest but makes a central “is it done?” answer harder to find.
3. **P1 — Two mission workspaces overlap.** `#/shell/:id` presents mission history, conversation, approvals and evidence summaries. `#/missions/:id` presents task controls and nine evidence tabs. The link between them is useful, but “Shell”, “Missions”, “mission controls”, and “Mission, routing & traces” do not make the boundary immediately clear.
4. **Addressed in this slice — Phone approval visibility.** Run identity, route details and the repeated goal summary took vertical space before the approval controls. Execution metadata now starts collapsed, and the goal summary follows the approval card. A targeted E2E assertion checks that the Approve action is in the 390×844 viewport. Preserve #352's merged approval reconciliation behavior.
5. **P2 — Evidence is dense in advanced destinations.** Agents includes lifecycle, conformance, catalog, price and benchmark provenance. Task Detail exposes nine tabs, including low-frequency technical evidence. The detail is valuable for audit work, but it competes with routine mission review.
6. **P2 — Several system destinations are explanatory rather than operational.** Memory, Routing, Traces, Tools and Settings transparently state what is available and planned, then link back to another screen. This is safer than implying unsupported capabilities, but a primary-nav placement can suggest that each is a working application.
7. **P2 — “Agents” reads as a daily destination despite being configuration/evidence.** Missions route automatically; Agents is mainly provider discovery, conformance and configuration guidance. Its placement beside Overview and Missions blurs daily work and administration.
8. **P3 — “Shell” is overloaded.** It labels the Overview presentation toggle, the standalone Missions conversation route and the CLI-first product idea. The current UI does not confuse these for all users, but the naming will matter more as the web/mobile command shell work proceeds.
9. **Accessibility note — Route changes focus `<main>`, but CSS removes its focus outline.** Existing E2E tests confirm focus moves after route changes and navigation links have `:focus-visible` styling. Sighted keyboard users may not get a visible indication of the new content region; decide whether a subtle route-focus cue is desirable during the navigation IA work.

## Baseline interaction counts

Counts are a scripted path inventory from the current UI and E2E locators, not a moderated usability study. “Click” excludes typing, load time and keyboard-only shortcuts.

| Journey | Current shortest path | Baseline activations | Status / friction |
| --- | --- | ---: | --- |
| Create and start a mission | Overview composer → Preview routing → Run recommended | 2 clicks + goal entry | Covered by `standalone-shell.spec.ts`; preview is an intentional safety step. |
| Find a running mission | Current mission → Watch this mission | 1 click | If another mission is selected, select it first (2 clicks); beyond the five-item summary, open diagnostics and use the register/search. |
| Respond to an approval | Overview → Review and decide → Approve/Deny | 2 clicks | Pending approvals are surfaced on Overview; the 390×844 shell places the decision in the first viewport after this slice. |
| Inspect result and verification | Open mission controls → Sessions tab → select session | 3 clicks from its conversation, typically 4 from history | Transcript/result and verification are not one consolidated result view. Overview Shell has a separate verification readout, adding another presentation path. |
| Continue a previous mission | Open history → inspect the disabled follow-up composer | No supported continuation count | Acceptance is **not met** by default: session input is capability-gated and disabled in the default fake harness. |
| Navigate primary screens | Select Overview, Missions or Agents | 1 click | At phone width these remain in the top row. A system destination takes More + destination (2 clicks). |
| Common phone operation | Create/start or answer a surfaced approval | Same as desktop: 2 actions after entry | 390 px overflow is asserted in E2E. Full real-phone/Tailscale behavior belongs to #352 and remains separate. |

The reported paths are minimum visible paths. Finding an older mission and inspecting deep verification evidence take longer as history and session counts grow.

## Evidence and test coverage

- `apps/web/e2e/calm-overview.spec.ts`: priority order, current/other attention missions, diagnostics disclosure, keyboard toggle and laptop/tablet/phone overflow.
- `apps/web/e2e/standalone-shell.spec.ts`: create → preview → start → completion, transcript reconciliation after reload, durable approval via keyboard, keyboard disclosure for execution details, approval visibility at 390×844, 320 px–1440 px layout and reduced motion.
- `apps/web/e2e/shell-view.spec.ts`, `demo-journey.spec.ts`, `review.spec.ts`: process selection, approval safety, mission inspection, verification states and task detail.
- `apps/web/e2e/about.spec.ts`: keyboard route, browser history, direct reload, practical-first orientation, accessible architecture disclosure, capability limits and 1440/900/390/320 px overflow.
- `apps/web/e2e/spotlight.spec.ts`: keyboard shortcut, destination filtering, keyboard navigation, focus restoration and a 390 px phone capture.
- `apps/web/e2e/agents-provider-lab.spec.ts`: Provider Lab tab navigation, saved recommendation approval boundary, explicit not-configured state and 390 px overflow.
- `apps/web/e2e/daily-driver-captures.spec.ts`: deterministic fake approval state, desktop/phone captures, approval ordering and first-viewport action visibility, phone overflow and successful approval.
- PR #352 is merged. Its remote-auth/reconnect E2E, `TaskDetail.tsx` approval reconciliation, and private mobile rollout documentation are part of the baseline. Its PR reports 9 focused Chromium remote-auth/reconnect scenarios; physical phone and real Tailscale Serve remain unverified.
- The #368 CI artifact exposed a capture race: desktop Overview was taken while mission/scheduler reads were still loading. #369 added readiness assertions. Compare the [baseline screenshots before this UX change](https://github.com/osovlanski/ai-control-plan/actions/runs/47822963293) with the [after screenshots](https://github.com/osovlanski/ai-control-plan/actions/runs/47830034101); both include Overview and pending-approval captures at 1440×1000 and 390×844. The after run passed the phone disclosure, first-viewport approval and capture checks. Artifacts expire after 14 days and serve as review evidence, not as permanent visual baselines.
- Local targeted Playwright execution is blocked in this executor because the Playwright Chromium download endpoint returned HTTP 403. GitHub Actions is the working browser environment. No physical phone/Tailscale session was run as part of this UI audit.

## Prioritized backlog

| Priority | Improvement | Rationale / dependency |
| --- | --- | --- |
| P0 | Define a supported “continue this mission” path (or mark the capability unavailable in the journey) | Daily-driver acceptance currently fails when session-input capability is off. Requires an explicit API/session contract and capability/state rules; do not simulate chat in UI. |
| P1 | Make completed result and verification one obvious destination | Reduce the current jump from conversation → task controls → Sessions → session ID. Reuse the same kernel evidence; do not add a parallel result store. |
| P1 | Simplify mission-workspace naming and entry points | Preserve the rich control surface, but make routine conversation/current state the default and label the detailed evidence/controls as advanced. Coordinate with #352 before changing `TaskDetail.tsx`. |
| P1 | Re-evaluate primary navigation: Overview and Missions as daily work; move Agents and the explanatory system screens under System/More | Better separates daily work from provider/configuration work. Coordinate before editing `App.tsx`, `shell/routes.ts` or `navigation.css`; keep URLs stable. |
| P2 | Reduce initial Agents and Task Detail density with progressive disclosure | Keep catalog provenance and run auditability; collapse rarely used evidence behind labels that explain what each panel contains. Provider Lab is integrated as a separate Agents tab; deeper run history remains a later slice. |
| P2 | Rework system placeholders only when their contracts are ready | Until then keep clear “available/planned” wording and one actionable link; avoid adding empty CRUD shells. |
| P2 | Establish one terminology decision for Shell/mission conversation/CLI | Needed before Web/mobile command-shell work; avoid building a third parallel command surface. |
| P2 | Give verification a primary “Result” summary while preserving per-check evidence | Surface pass/fail/blocked/skipped and then allow drill-down. Never describe skipped or blocked checks as passing. |
| P3 | Review visible route-focus treatment | Existing focus movement is tested, but the main landmark outline is suppressed. Decide with the shared-navigation owner; add a keyboard assertion if changed. |

## Recommended navigation and information architecture

**Daily work:**

- **Overview** — attention queue, current/running mission summary and fast create/preview/start.
- **Missions** — searchable/recent history, conversation, approvals, results and a clear route to advanced controls.

**System / More:** Agents (including the read-only Provider Lab tab), Memory, Routing, Traces, Tools and Settings. Keep About as a final/help destination, not an operational screen. Retain all existing deep links and hash routes. Global Spotlight should be an overlay for jump/search/commands, not another destination. Treat the Shell/CLI presentation as one future command-shell workstream so Overview and Missions do not acquire parallel command interfaces.

This is a recommendation for the next coordinated navigation slice. The current rail is shared infrastructure and active work must be checked before editing it.

## File ownership and dependencies for parallel UI work

| Area | Primary files | Workstream / coordination |
| --- | --- | --- |
| Shared app and route registry | `apps/web/src/App.tsx`, `apps/web/src/shell/routes.ts`, `apps/web/src/styles/navigation.css`, matching tests | Coordinate as one owner. Spotlight and any nav IA change intersect here. No changes in this audit. |
| Overview and daily workflow | `OrbitalBoard.tsx`, `board/CalmOverview.tsx`, `board/TaskRegister.tsx`, `board/Inspector.tsx`, `shell-view/ShellView.tsx`, `board/useBoard.ts` | Reuse `useBoard()` as the single kernel read. Avoid recomputing mission state or adding a second store. |
| Missions, approvals, mobile reconnect | `shell/StandaloneShell.tsx`, `shell/MissionShell.tsx`, `TaskDetail.tsx`, `shell/FollowUpComposer.tsx`, `e2e/remote-auth.spec.ts`, `e2e/reconnect.spec.ts`, `docs/autopilot/mobile-web-rollout.md` | #352 is merged. Preserve its private Tailscale/auth/reconnect contract and focused E2E coverage when scheduling follow-up work. |
| Agents and provider evidence | `shell/Agents.tsx`, `shell/runtime-registry.ts`, `styles/applications.css`, `e2e/agents-*.spec.ts` | Provider Lab is a read-only tab inside this owner, backed by the scheduled Gemini autopilot summary; no parallel top-level Lab screen or run/enable control. |
| About | `shell/About.tsx`, `styles/about.css`, `e2e/about.spec.ts` | About V2 now leads with user outcomes and keeps the detailed Linux analogy in an accessible disclosure; retain the verified architecture boundaries and capability statements. |
| System workspaces | `shell/ApplicationWorkspace.tsx`, `styles/applications.css` | Coordinate with ownership of Memory/Routing/Traces/Tools/Settings API contracts; current pages are explanatory, not CRUD. |
| This audit evidence | `apps/web/e2e/daily-driver-captures.spec.ts`, `.github/workflows/web-ui-evidence.yml` | Test/capture only. CI browser is available; local Chromium download is blocked here. |

## Handoff for the Agentic OS Development Control Center Page

- **Current UI baseline:** `origin/main` includes #367’s approval-before-transcript placement, #368’s fake-provider desktop/phone capture workflow, #377’s Spotlight navigation, #376’s keyboard route-focus cue and #378’s read-only Provider Lab tab in Agents. This slice makes About practical-first and moves detailed architecture behind an explicit disclosure without changing capability claims.
- **Parallel boundary:** #352 is now merged for private Mobile Web over Tailscale. Its remote-auth/reconnect tests, approval reconciliation, and rollout documentation are the baseline; physical phone and real Serve remain unverified. Keep the public-Web ADR (#365) separate; no deployment or gateway is authorized by this audit.
- **Readiness gap:** common create/start, find, approval, result and navigation routes have automated fake-provider coverage. Generic mission continuation is not available by default; result/verification discoverability is the clearest UX gap.
- **Recommended sequence:** #375 established shared daily/System navigation; #377 added searchable Spotlight, #376 added visible route focus for keyboard users, and #378 integrated the scheduled Provider Lab summary into Agents. About V2 now addresses the help/architecture destination. The clearest remaining daily-driver gaps are supported mission continuation and a single obvious result/verification destination; coordinate their `TaskDetail.tsx`/API ownership with the public gateway work before editing. Command execution is intentionally not part of Spotlight until its contract is defined.
- **Operational boundary:** no OCI restart/deploy, Stage 4/G15 change, real provider call, public resource or automatic merge was performed or is implied.
