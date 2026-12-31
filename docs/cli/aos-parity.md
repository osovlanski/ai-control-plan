# `aos` CLI parity inventory

Status: inventory for `p1-3-aos-cli`. It lists what the Web UI does, which API route each action uses, and which `aos` command covers it, or should. The current command groups are `shell`, `inbox`, `status`, `version`, `task`, `session`, `ideas`, `autopilot`, `schedule`, `models` and `runtimes`. The entry point is `apps/cli/src/main.ts` and the package bin is `apps/cli/bin/aos.mjs`. Rows whose "Today" column is "—" are unbuilt; the "Proposed" column is a plan for them.

Source: the roadmap delta of 2026-11-20 (section A.2 drive against 170e627, matrix A.3, findings F1 to F7). It was not re-driven for this document. Where code and this file disagree, the code wins and this file needs a fix.

Scope rules:

- `aos` talks to the plane only through routes, on loopback, with the workspace credential. It never opens the database and never calls `loadConfig`.
- The CLI reuses the plane's own pure helpers (as `runtimes` does with `apps/web/src/shell/runtime-registry.ts`). It does not recompute routing, approval or verification state.
- Autopilot write routes need the `autopilot.operate` secret, which only the owner holds. They are out of p1-3.
- Read-only commands (slice 1) shipped ahead of `p0-7-replacement-drill` (decision D-D, 2026-11-21: they add no write path). The act half (slice 2) still depends on the drill.

How to run it: `pnpm -s aos …` from the repository root, or `apps/cli/bin/aos.mjs …` (the package `bin`). Both print only the command's output, so `--json` pipes into `jq`. Plain `pnpm aos …` also prints pnpm's script banner on stdout, which breaks a JSON parser (F1).

## Quickstart: from a saved idea to a verdict

With dependencies installed, run this setup from the repository root in a
terminal. Use a free loopback port (44176 in this example). The temporary
workspace uses only fake assistants and runs in Harness single mode.

```sh
demo_home=$(mktemp -d)
mkdir -p "$demo_home/personal"
demo_repo="$demo_home/demo-repo"
git init -q --initial-branch=main "$demo_repo"
git -C "$demo_repo" -c user.name='AOS Demo' -c user.email='aos-demo@example.com' \
  commit -qm 'Initialize demo repository' --allow-empty
cat > "$demo_home/personal/config.yaml" <<YAML
api:
  host: 127.0.0.1
  port: 44176
repoAllowlist: ["$demo_repo"]
mcp:
  repos:
    demo: "$demo_repo"
assistants:
  fake-a:
    provider: fake
  fake-b:
    provider: fake
YAML
printf 'Demo workspace: %s\n' "$demo_home"
AGENT_PLANE_HOME="$demo_home" AGENT_PLANE_WORKSPACE=personal \
  AGENT_PLANE_HARNESS_SINGLE_MODE=1 pnpm --filter @agent-plane/api start
```

Once the API is listening, open a second terminal at the repository root.
Substitute the printed workspace path, then use the `id` and `taskId` from
the JSON responses for the next commands.

```sh
unset AOS_API_URL AOS_CREDENTIAL_FILE
export AGENT_PLANE_HOME='<demo-workspace-path>'
export AGENT_PLANE_WORKSPACE=personal

node apps/cli/bin/aos.mjs ideas add --title 'Parser documentation' \
  --goal 'Document the parser entry points' --stage ready_to_plan \
  --success 'List the public entry points' --json
node apps/cli/bin/aos.mjs ideas create-task '<idea-id>' --repo demo --json
node apps/cli/bin/aos.mjs task route '<task-id>' --assistant fake-b
node apps/cli/bin/aos.mjs task start '<task-id>'
node apps/cli/bin/aos.mjs task events '<task-id>' --follow
node apps/cli/bin/aos.mjs task verdict '<task-id>'
node apps/cli/bin/aos.mjs task show '<task-id>'
```

`task route` records a routing decision without starting a run. `task start`
selects an assistant again by default and prints the actual choice. To
request the assistant from the preview, pass `--assistant fake-b` to
`task start`.

The fake run reaches `COMPLETED`, `task verdict` reports
`Verification: PASSED` for the demo fixture, and `task show` lists the
source idea at revision 1. Stop the API with Ctrl-C when finished.

To create a task directly in a workspace with an agent user configured, run
`aos task new "Implement parser diagnostics" --repo <alias-or-path> --run-as agent`.
Both creation commands accept an `mcp.repos` alias or an allowlisted absolute
repository path via `--repo`. Supply it explicitly. The CLI never uses the
working directory as the repository. `ideas create-task` requires `--repo`
because saved ideas lack a task type. `--run-as agent` is available on
`task new` and requires a repository. Creation leaves the task unstarted.

## Findings F1 to F7

- **F1** (fixed in slice 1): the documented `pnpm aos … --json` is not machine-readable, because pnpm prints its script banner on stdout. `apps/cli/package.json` now has `bin: { aos: ./bin/aos.mjs }`, and this file documents `pnpm -s aos`. `test/cli-hygiene.test.ts` runs the bin in a child process and pipes `--json` into a JSON parser. `pnpm exec aos` from the root still needs the root to depend on the package, which slice 1 does not change (root `package.json` is outside `apps/cli/**`).
- **F2** (fixed in slice 1): a missing credential surfaced as a raw `ENOENT … lstat`. It now says that no workspace credential was found at `<path>`, that you start the plane once (`pnpm dev`) or pass `--credential` or `AOS_CREDENTIAL_FILE`, and exits 1.
- **F3** (fixed in slice 1): provider aliases. `aos runtimes catalog <provider>` now accepts a harness name (`claude-code`, `codex`) when exactly one entry has it, and a miss lists every provider id with its harness name, so "claude" points at `anthropic (harness claude-code)`.
- **F4**: two ways to find credentials. `aos` uses the credential file; `morning-report.mjs` uses `--token-file` or `AGENT_PLANE_TOKEN`. Use `aos autopilot report [--scope]` for the report and optional scope estimate with the standard workspace credential. The existing script still supports its own credential options.
- **F5** (covered for a single task): `aos task approvals` uses the same reconciliation as the Web. It reads task detail, sessions and events to list pending requests.
- **F6**: routes that no web client calls: `POST /api/tasks/:id/composition/opt-ins`, `POST /api/schedules`, `DELETE /api/schedules/:id`, `GET /api/scores`, `GET /api/decisions*`, `GET /api/memory/proposals`, `GET /api/registry/*`, `GET /api/composition/{shadow,asset-usage,asset-scores}`, all of `/api/autopilot/*`, and `/api/sessions/:id/input-{capability,enablement}`. These are natural CLI-first rows.
- **F7** (fixed in slice 1): exit codes were stable in code, but `--help` never stated them. The top-level usage and each group's usage now list them.

## Web action, API route and CLI command matrix

Columns:
- **Today**: what `aos` offers now. "—" means nothing.
- **Proposed**: the command name I suggest.
- **Tier**: P0 = the daily-driver path (goal → watch → approve or stop → verdict), P1 = useful next, V = intentionally visual (no CLI equivalent planned), C = CLI-first (no web caller today, F6).

| Web action (component) | API route | Today | Proposed | Tier |
|---|---|---|---|---|
| Sign in from the launcher (`auth.ts`) | `POST /api/auth/bootstrap` | `pnpm --filter api open` | — (stays a browser flow) | V |
| Workspace header (`App.tsx`, `NewTask.tsx`) | `GET /api/workspace`, `/api/meta`, `/api/health` | **`aos status`** | — | P0 |
| Installed version (`UserMenu.tsx`, `VersionCard.tsx`) | `GET /api/version` | **`aos version [--json]`** (`tasks.read`), and the first line of `aos status` | — | P0 |
| Scheduler readout (`App.tsx`, `readouts.tsx`) | `GET /api/scheduler/status` | **`aos status`** | — | P0 |
| New mission / shell goal (`NewTask.tsx`, `ShellView.tsx:141`) | `POST /api/tasks` | **`aos task new "<goal>" [--repo <alias-or-path>] [--run-as agent] [--json] [--idempotency-key <key>]`** (`commands.write`). Creates an unstarted task from a goal. | — | P0 |
| Route preview (`NewTask`, `ShellView`) | `POST /api/tasks/:id/route` | **`aos task route <id> [--assistant <id>] [--model <id>] [--json]`** (`commands.write`). Records a routing decision. With `--model`, also previews the composition that evaluates the override. | — | P0 |
| Composition preview (`NewTask`) | `POST /api/tasks/:id/compose` | **`aos task compose <id> [--assistant <id>] [--model <id>] [--json]`** (`commands.write`). Shows the plan and the digest for `task start --digest` when composition succeeds. | — | P1 |
| Run (`NewTask`, `ShellView`) | `POST /api/tasks/:id/start` | **`aos task start <id> [--assistant <id>] [--model <id>] [--max-runtime <minutes>] [--digest <sha256:…>] [--json]`** (`tasks.start`). The plane routes at start. Pass a reviewed composition digest to confirm it. Retry with the same arguments, plane and credential to replay the initial start. | — | P0 |
| Compare / race (`NewTask`) | `POST /api/tasks/:id/parallel` | — | `aos task compare\|race <id> <a> <b>` | P1 |
| Saved planning drafts (Missions → Ideas) | `GET /api/mission-ideas` | **`aos ideas ls [--stage <stage>]`**, **`aos ideas show <id>`**; both support `--json` and use the workspace credential with `commands.write` | — | P1 |
| Create, edit or move a planning draft | `PUT /api/mission-ideas/:id` | **`aos ideas add\|edit`** with a client UUID and expected revision | — | P1 |
| Create a task from a ready idea | `POST /api/tasks` | **`aos ideas create-task <idea-id> --repo <alias-or-path>`** (`commands.write`). Records the source idea and revision. | — | P1 |
| Mission list / attention (`useBoard`, `Overview.tsx:29`) | `GET /api/tasks` | **`aos task ls [--attention] [--state] [--stage]`** (`--attention` = the plane's stage `needs-you`) | — | P0 |
| Mission detail (`TaskDetail`, `Inspector`) | `GET /api/tasks/:id` | **`aos task show <id>`** (detail, stage from `GET /api/tasks`, and the provenance block) | — | P0 |
| Context readout (`TaskDetail`) | `GET /api/tasks/:id/context` | **`aos task context <id> [--json]`** (`context.read`). Displays the plane's observation, freshness, and continuation state when available. | — | P0 |
| Run and handoff provenance (`TaskProvenance`, `TaskDetail` Provenance tab, tlm-03) | `GET /api/tasks/:id/provenance` (API 2.12) | **`aos task provenance <id> [--json]`** (tlm-03); embedded by `aos task show` (same read, same `provenanceText`) | — | P1 |
| Reviews by another assistant, bound to a commit (`TaskReviews`, `TaskDetail` Checks) | `GET /api/tasks/:id/reviews` (API 2.48) | **`aos task reviews <id> [--json]`** | — | P1 |
| Ask for a review (`TaskReviews`) | `POST /api/tasks/:id/reviews` (API 2.48) | **`aos task review <id> [--assistant <id>] [--json]`** (`commands.write`) | — | P1 |
| Fix what a review found (`TaskReviews`) | `POST /api/tasks/:id/reviews/:reviewId/fix` (API 2.49) | **`aos task fix <id> [--assistant <id>] [--json]`** (`tasks.read`, `commands.write`). Takes the newest review. | — | P1 |
| Review until it passes, and stop that (`TaskReviews`) | `POST /api/tasks/:id/review-loop`, `POST /api/tasks/:id/review-loop/stop` (API 2.52) | **`aos task review-loop <id> [--stop] [--json]`** (`commands.write`). Its state is in `aos task reviews`. | — | P1 |
| Run estimate and recommendation (`TaskDetail` Usage tab, qcq-03) | `GET /api/tasks/:id/estimate` (API 2.15), `GET /api/tasks/:id/estimates/recorded` (API 2.16) | **`aos task estimate <id> [--deadline] [--approval-required] [--assistant]`**, **`aos task estimate <id> --recorded`** (qcq-03) | — | P1 |
| Parent estimate of a task and its subtasks (`TaskDetail` Usage tab, "Subtasks", qcq-06 S4) | `GET /api/tasks/:id/estimate/breakdown` (API 2.30) | **`aos task estimate <id> --breakdown [--json]`** (qcq-06 S4) | — | P1 |
| Live activity (`TaskDetail.tsx:50`, SSE) | `GET /api/tasks/:id/events`, `/events/stream` | **`aos task events <id> [--follow] [--json]`** (NDJSON when following; exits when the stage is `done`) | — | P0 |
| Routing evidence (`TaskRouting`, `TaskDetail`) | `GET /api/tasks/:id/routing` | **`aos task routing <id>`** | — | P1 |
| Sessions, verification (`TaskDetail`, `reads.ts`) | `GET /api/tasks/:id/sessions`, `/api/sessions/:id`, `/verification`, `?groupId`, `?parentTaskId` | **`aos task verdict <id>`** (last ended run: `GET /api/sessions/:id` for a Harness run, else its `verification.result` event; label from the web's `verificationVerdict`); **`aos session ls <taskId>`** and **`aos session show <id>`** | — | P0 |
| Progress and handoff notes (`TaskDetail.tsx:364,485`) | `GET /api/tasks/:id/files/{progress,handoff}.md` | **`aos task notes <id> [--json]`** (`tasks.read`). The handoff note is available after a checkpoint. | — | P1 |
| Composition history and budget (`Composition.tsx`) | `GET /api/tasks/:id/composition`, `GET /api/tasks/:id/composition/budget` | **`aos task composition <id> [--json]`** (`tasks.read`). JSON returns `{history, budget}`. | — | P1 |
| Composition memory shadow (`Composition.tsx`) | `GET /api/composition/memory-shadow` | — | — | P1 |
| Inspect pending approvals | `GET /api/tasks/:id`, `/sessions`, `/events`, `GET /api/sessions/:id` | **`aos task approvals <id> [--json]`** | — | P0 |
| Approve / deny (`TaskDetail`, `ShellView`, `MissionShell`) | `POST /api/tasks/:id/input` | **`aos task approve\|deny <id> --request <rid> [--json]`** (`commands.write`). Use `task approvals` to find the request ID. | — | P0 |
| Cancel (`TaskDetail`, `Inspector`, `ShellView`) | `POST /api/tasks/:id/cancel` | **`aos task stop <id> [--json]`** (`commands.write`). Check the resulting state with `task show`. | — | P0 |
| Run now (`Inspector`, `ShellView`) | `GET /api/tasks/:id/wait`, `POST /api/tasks/:id/run-now`, `GET /api/tasks/:id` | **`aos task run-now <id> [--json]`** (`tasks.read`, `commands.write`). Sends the observed wait generation and reports the dispatch phase and task state. | — | P1 |
| Task status | Task detail, events and the last run’s verification | **`aos task status <id> [--json]`**. State, stage, pending approval count, last event and verdict. | — | P0 |
| Inspect a task's wait | `GET /api/tasks/:id/wait` | **`aos task wait <id> [--json]`** (`tasks.read`). Shows the condition, open dispatch, and resource status. | — | P0 |
| Attach wait (`Inspector`) | `POST /api/tasks/:id/wait` | — | `aos task wait <id> --until <iso> [--quota]` (proposed write flags) | P1 |
| Checkpoint, list checkpoints (`TaskDetail`, `ShellView`) | `POST /api/tasks/:id/checkpoint`, `GET …/checkpoints` | **`aos task checkpoint <id> [--list] [--json]`**. Creating uses `commands.write`. Listing uses `tasks.read`. | — | P1 |
| Restart (`TaskDetail`, `Restart.tsx`) | `POST /api/tasks/:id/restart` | **`aos task restart <id> [--json]`** (`commands.write`). Continues a task offered crash recovery. | — | P0 (recovery) |
| Hand off (`ShellView`), handoff history (`TaskDetail`) | `POST /api/tasks/:id/handoff`, `GET …/handoffs` | **`aos task handoff <id> [--to <assistant>] [--json]`**, **`aos task handoffs <id> [--json]`** | — | P0 (recovery) |
| Inspect comparison (`TaskDetail`) | `GET /api/tasks/:id/comparison` | **`aos task comparison <id> [--json]`** (`tasks.read`). Shows candidate runs and the recorded decision, if any. | — | P1 |
| Resolve comparison (`TaskDetail`) | `POST /api/tasks/:id/comparison/resolve` | — | `aos task compare resolve <id> <run>` | P1 |
| Accept a finished result, ask for a fix (`DecisionCard`) | `POST /api/tasks/:id/result/{accept,fix}` | — | `aos task accept <id>`, `aos task fix <id> "<text>"` | P1 |
| Follow-up message (`FollowUpComposer.tsx:57`) | `POST /api/sessions/:id/inputs` | — | `aos session say <id> "<text>"` | P1 |
| Delivery recovery (`DeliveryRecovery`, `delivery.tsx`) | `GET /api/inputs/unresolved`, `POST /api/inputs/:id/{retry,cancel}` | **`aos inbox`** lists delivery issues | `aos inputs retry\|cancel` | P1 |
| Schedules: list, show, overlap (`readouts.tsx`) | `GET /api/schedules[/:id]`, `PATCH /api/schedules/:id` | **`aos schedule ls\|show`** | `aos schedule set-overlap` | P1 |
| Scheduled page: the week's runs (`ScheduledMissions.tsx`) | `GET /api/schedules/runs` | — | — | P1 |
| *(no web caller)* | `POST /api/schedules`, `DELETE /api/schedules/:id` | — | `aos schedule new\|rm` | C |
| Agents app (`shell/Agents.tsx`) | `/api/assistants*`, `/api/runtimes/catalog`, `/api/cooldowns` | **`aos runtimes …` (9 commands)** | keep; fix F1–F3 | done |
| Model catalog (`ModelCatalog.tsx`) | `GET /api/models[/:id]` | **`aos models ls\|show [--json]`** (`models.read`). Use `show <id>` with a qualified key, bare ID, or alias. | — | P1 |
| Refresh model catalog (`ModelCatalog.tsx`) | `POST /api/models/refresh` | **`aos models refresh [--json]`** (`commands.write`). Looks for new models, scores and prices. | — | P1 |
| Approve a model price (`PriceProposals.tsx`) | `POST /api/models/prices/approve` | **`aos models prices`** lists what waits; **`aos models approve <digest>...`** enters it (`commands.write`). | — | P1 |
| *(no web caller)* | `GET /api/scores`, `/api/decisions*`, `/api/composition/{shadow,asset-*}`, `/api/memory/proposals`, `/api/registry/*` | DB-reading bins | `aos telemetry …` read-only, over routes | C |
| *Cockpit Schedule shows the plane's Autopilot state* | `GET /api/autopilot/state`, `/report`, `/scope`, `/publications`, `/externals`, `/restore*`, `/attempts/:id/acceptance` | **`aos autopilot status`**, **`aos autopilot acceptance <attemptId>`**, and **`aos autopilot report [--window <id>] [--scope [--day YYYY-MM-DD]] [--json]`**. With `--scope`, JSON is `{report, scope}`; a scope error preserves the report and exits 1. | `aos autopilot publications` | C |
| *(no web caller)* | `POST /api/autopilot/{start,stop,dispatch,windows,attestations,release}`, `…/requeue`, `…/resolve` | — | Out of p1-3. They need the `autopilot.operate` secret, which only you hold. A later `aos autopilot` write group would prompt for it, never store it. | C, owner |
| Orbital field, layout, Overview toggle, keyboard palette (`OrbitalField`, `CommandBar`) | reads above | — | none: visual by design | V |
| About, Applications placeholders, Settings text (`About.tsx`, `ApplicationWorkspace.tsx`) | none | — | none | V |
| Composition and verification rendering, mobile approvals (U3, U4) | reads above | — | the data is covered by `task show` / `verdict`; the cards stay visual | V |

**CLI-only workflows worth capturing** (each one is a reason to prefer the CLI, not just matching the web):
1. `aos task new "<goal>" --watch` exits on the verdict: 0 PASS, 1 FAIL, 3 waiting on you (approval or input), 4 blocked. This gives scripts and cron one call from goal to outcome.
2. `aos approvals` across all tasks, plus `aos task approve <id>` when only one request is open. This answers "what needs me" from SSH or a phone terminal.
3. `aos task events <id> --follow --json` as NDJSON, for `jq`, `grep` and log capture.
4. `aos status`, a one-shot health readout (meta, scheduler, cooldowns, unresolved inputs) with a non-zero exit when degraded. The heartbeat and Doctor could reuse it.
5. `aos autopilot report --scope --json` reads the morning report and current backlog estimate with the standard CLI credential (F4). Use `--day YYYY-MM-DD` to set the UTC baseline for newly added items.
6. `aos task provenance <id> --json | jq …` (shipped by tlm-03); `aos task show <id> --json | jq .provenance` (shipped by slice 1).

## Planned slices

- Slice 1, read-only inspection and hygiene (**shipped**): `aos status`, `aos task ls|show|events [--follow]|verdict`, fixes for F1, F2, F3 and F7, and observed-call parity rows for the P0 reads (`apps/cli/test/task-parity.test.ts`). Files: `apps/cli/**` only.
- Slice 2, act: `task new|route|start|approve|deny|stop|restart|handoff`, `aos approvals`, and `--watch` with verdict exits.
- Later: schedule edits, `models`, `inputs`, Autopilot reports and `telemetry`, absorbing `scripts/morning-report.mjs`.
- `tlm-03` and `p1-3` both write `apps/cli/**`, so they must not run in parallel. tlm-03 shipped `aos task provenance` first; slice 1's `aos task show` should embed that same read (and `provenanceText`) as its provenance block rather than add another.

## Priorities for a terminal mission workflow

1. **Read-only inspection available.** Use `aos task routing` and `aos session ls|show` alongside task provenance and verdict. Use `aos shell` in a terminal to choose a recent mission, read its current state and Harness sessions, or follow its events. Ctrl+C returns from event follow, b goes back, and q exits. `aos inbox` or i in the shell shows missions marked needs-you and messages with unresolved delivery.
2. **Mission actions after the p1-3 replacement drill.** Add task creation, route preview, start, approve/deny and stop first. Then add `aos session say` over the session-input endpoint, honoring its capability and delivery state. The shell can reuse those commands as the interactive workflow grows.
3. **Independent operator reads available.** Use Autopilot status and attempt acceptance, plus schedule list/show. Keep Autopilot controls under their existing operator authorization paths.

## Acceptance for the inventory (from the roadmap delta, A.6)

1. This file lists every route that `apps/web/src/api.ts` and `TaskDetail.tsx` call, each with a CLI command or an explicit V, C or owner reason. A test that fails when a web call has no row is part of p1-3, not of this document.
2. Each P0 row gets an observed-call parity test, from both the web client and the CLI, against a real plane.
3. Each command's `--help` lists its route, the capability it needs, `--json` and the exit codes: 0 ok, 1 failure, 2 usage; `--watch` adds 3 (waiting on you) and 4 (blocked).

The [one-command run guide](aos-run.md) covers `aos run`, confirmation and in-place approvals.
