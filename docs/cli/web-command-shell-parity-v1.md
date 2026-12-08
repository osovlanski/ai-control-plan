# Web Command Shell and CLI parity V1

Status: draft implementation matrix for the Web shell command layer.

## Discovery snapshot

- Based on `origin/main` at `b3bc492` (2026-12-08), after PR #373.
- `apps/web/src/shell-view/ShellView.tsx` already provides a task table, selected-task event/detail panes, goal route/composition preview, start, approve, deny and cancel flows, handoff, run-now, restart, and keyboard shortcuts.
- `apps/web/src/shell/StandaloneShell.tsx` is the separate mission conversation view. It is not changed here.
- `apps/cli/src/main.ts`, `task.ts`, `status.ts`, `inbox.ts` define the CLI surface. The CLI talks through its loopback HTTP client and named capabilities; this PR does not import the CLI client into the browser.
- Spotlight V1 (#377) is merged. This change does not edit Spotlight or its global shortcut.
- The repository reported no open PRs at discovery. Remote branches matching Spotlight and the recent daily-driver UX work are already ancestors of `main`; no shell parity work was found in an open PR. Old Claude/Codex refs remain on the remote, so the task uses its own worktree and branch.
- `graphify-out/graph.json` was absent; source discovery used targeted file and symbol searches.

## CLI-to-Web command capability matrix

The `:` prefix makes commands distinct from free-text task goals. Plain text remains the current mission creation flow. A command unsupported by this V1 is refused with help text and never converted into a task goal.

| CLI operation | Web shell V1 | Server capability / boundary | Notes |
|---|---|---|---|
| `aos status` | `:status` | `tasks.read` | Counts the shell's current task snapshot and reports selected task and read failures. |
| `aos task ls` | `:task ls` | `tasks.read` | Focuses the existing task table; no separate client-side task store or state derivation. |
| `aos task show <id>` | `:task show <id>` | `tasks.read`, then existing session/event reads | Only IDs present in the current plane task list can be opened. |
| `aos inbox` | `:inbox` | `tasks.read` | Selects the first `NEEDS-YOU` task. Unresolved delivery items stay in their existing delivery UI; this command does not claim full inbox parity. |
| New goal / `aos task new` | Plain goal, or `:task new <goal>` | `tasks.create`; preview uses existing route/composition endpoints | The first Enter on plain text starts only after the existing route/composition preview; `:task new` leaves that preview visible for review. |
| `aos task route <id>` | `:task route <goal>` | `tasks.create`, `tasks.route`, existing composition route | V1 previews a new goal. Arbitrary existing task IDs are not routed by the shell command. |
| `aos task start <id>` | Enter on a reviewed goal preview | `tasks.start`; composition digest is sent when available | No direct `:task start <id>`: start stays bound to the existing visible preview and composition drift guard. |
| `aos task approve <id> --request <rid>` | `:task approve`, touch button, or `a` | `approvals.respond` | Uses the shell's focused pending request; no request ID is accepted from free text. |
| `aos task deny <id> --request <rid>` | `:task deny`, touch button, or `d` | `approvals.respond` | Existing confirmation step remains required. |
| `aos task stop <id>` | `:task stop`, touch button, or `c` | `tasks.cancel` | Existing `[y/n]` confirmation remains required. |
| `aos task events <id>` / `verdict` / `context` / `notes` | Existing log, Verify, Ctx and Files detail tabs | Existing `events.read`, `events.stream`, `sessions.read`, `context.read`, `tasks.read` | Visual evidence remains in the detail panes; no duplicate text renderer is introduced. |
| `aos task handoff`, `run-now`, `restart` | Existing `h`, `r`, `Restart` controls | Existing authenticated API calls | Preserved. Not duplicated as text commands in V1. |
| `aos ideas`, `models`, `runtimes`, `schedule`, `autopilot`, `session` groups | No command in the task shell | Varies by CLI operation | Intentionally outside this task shell's daily-driver subset; use their existing Web screens or CLI. |
| Arbitrary Bash, SSH, shell pipelines | Unsupported | None | Refused. No process execution or remote execution path is added. |

The local command descriptor lists the existing/narrow operation capabilities for discovery and parity review. It does not grant permissions. Browser authentication and API route authorization remain authoritative; no API client, auth contract, or server route is modified.

## V1 UX and verification

- `:help` documents commands and existing keys.
- `Tab` completes a colon command; for plain text it keeps the existing route preview behavior.
- Arrow and keyboard controls continue to work outside the input; Enter in the input runs only a recognized colon command or the existing plain-goal flow.
- Touch shortcuts expose New goal, Tasks, Inbox, Approve, Deny, Stop and Help, with 44px minimum targets at 390px width.
- Focused unit tests cover parsing, completion, explicit capability metadata and fail-closed unsupported commands. Browser e2e covers keyboard, confirmation, touch target and no-overflow behavior at 390px.

## File ownership map

Owned by this change:

- `apps/web/src/shell-view/commands.ts` — command descriptors, parser and completion.
- `apps/web/src/shell-view/commands.test.ts` — focused parser/descriptor tests.
- `apps/web/src/shell-view/ShellView.tsx` — command dispatch and touch shortcuts over existing handlers.
- `apps/web/src/styles/shell-view.css` — shell-local responsive controls/help only.
- `apps/web/e2e/shell-view.spec.ts` — existing browser acceptance surface.
- `.github/workflows/web-ui-evidence.yml` — runs the focused 390px shell browser case in the existing Chromium evidence job.
- `docs/cli/web-command-shell-parity-v1.md` — capability matrix and gaps.

Explicitly untouched: `apps/notifier/**` and its configuration, `apps/web/src/App.tsx`, routes, `apps/web/src/api.ts`, Spotlight implementation, Public Gateway/authentication, shared API contracts/routes, `StandaloneShell.tsx`, and OCI/production configuration.
