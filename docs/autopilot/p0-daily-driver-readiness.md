# P0 daily-driver execution-readiness blocker (2026-12-11)

Status: **PROPOSED**, with one owner-run result (see [Step A result](#step-a-result-2026-12-11)). This is an investigation. Nothing was applied: no config change, no restart,
no task started, no scheduling change. Both tasks (`AG-mxj12p8t3`, `AG-mxj1cfkd4`) and their
attempt rows are untouched.

Evidence base:

- Code: `main` at `c23425d`. The live plane runs `1008f03`. Every file traced below is identical
  between the two (`git diff 1008f03 c23425d` is empty for the composer, router, provisioning,
  runtime kinds, server start route, orchestrator, run estimate and CLI).
- Host, read only: the live database opened with `sqlite3 -readonly`, the workspace config read
  without secrets, and one `aos task estimate --json` call (a GET). No POST was sent: a compose
  preview writes an immutable attempt row, so none was run against the live plane.
- Isolated reproduction: `packages/core/test/composer/p0-daily-driver-policy.test.ts`, synthetic
  inputs, no provider, no plane. 5 tests, all pass.

## 1. Verified root cause

There are three independent blockers. Fixing only the first leaves both tasks unable to start.

### R1. The router picks a candidate that the composer must refuse

The workspace sets `policy.approvalMode: prompt-on-escalation`, and `composer.enabled: true`,
`composer.requireRevision: true`, with neither `permitAmbient` nor `permitPartial` set (both default
false, `apps/api/src/config.ts:1318-1319`).

Stage 5 (`packages/core/src/composer/policy.ts`) then fails Codex twice for every task:

1. **Approval mode.** The Codex harness accepts only `auto-approve` and `read-only`
   (`packages/core/src/runtime-kinds.ts:51`). The workspace mode is `prompt-on-escalation`, so the
   `harness_refuses` filter fires. This alone decides the reason `policy_unenforceable`
   (`policy.ts`, the `failure` precedence line). It is independent of risk: risk `normal` keeps the
   workspace mode and risk `high` maps to the same mode. That is why the 1+1 prompt and the
   high-risk coding mission fail identically.
2. **Profile fidelity.** `codexProvisioningPlan` always returns `fidelity: "partial"`, because
   `~/.codex` stays visible: moving `CODEX_HOME` would move `auth.json` with it
   (`packages/adapters/src/provisioning.ts:266-300`). Partial is not permitted and ambient is not
   permitted, so `partial_not_permitted` and `isolation_unavailable` fire as well. That is the text
   the CLI printed: "isolation unavailable: the profile is partial and partial is not permitted; the
   workspace does not permit ambient".

The router never sees either constraint for these tasks. Its approval-mode filter
(`apps/api/src/modules/router.ts:359-363`) runs only when `costPolicy || catalog ||
modelsDenied.length`. The live config has no `models.costRouting`, no fresh account catalog applied,
and no denials, so the check is skipped and Codex passes routing (`routing_decisions` 347 and 349:
`personal-codex passedFilters: true`). The router has no notion of profile fidelity at all.

Codex then wins because of the `auto` rule (`router.ts:208-218`): it sorts eligible candidates by
`quota.usedPercent ?? 0`. Claude had an observed 55%. Codex had no observation, which counts as 0%,
that is, full headroom. **An unknown quota is ranked as the best quota**, so Codex wins every `auto`
route whenever Claude has used any quota. This is the same defect class as the M16 no-basis rule
(absence must never become 0).

The limitation was known: the comment on `PERSONAL_DEFAULTS.policy` (`config.ts:695-704`) says
`prompt-on-escalation` makes any `personal-codex` invocation fail at once with
`policy_unenforceable`. The live config sets it anyway, and nothing stops routing from choosing Codex.

### R2. No task without a repository can start under `requireRevision`

`orchestrator.compositionUnbindable` (`apps/api/src/modules/orchestrator.ts:1224-1229`) returns
`no_repository` for any task with no repository. With `composer.requireRevision: true`, the start
route answers 422 before composing (`apps/api/src/server.ts:1528-1534`). That holds whichever
assistant is chosen. The kernel has a scratch directory for repository-less tasks (K19k,
`orchestrator.ts:890-893`), but a composition revision cannot bind to it.

The preview path does not apply that check: `POST /api/tasks/:id/compose` runs the full pipeline,
so the CLI showed a composition failure (R1) instead of the earlier, decisive one. The live history
shows the same thing: 17 `nightly retro` tasks were `skipped no_repository` at wake on 2026-12-10.

### R3. The CLI cannot create a task that could start

The API accepts `repoPath` (allowlisted) and `runAs: "agent"` on `POST /api/tasks`
(`server.ts:866-950`). The CLI sends neither: `aos task new` and `aos ideas create-task` post
`goal`, `constraints`, `profile` and, for an idea, `sourceIdea` (`apps/cli/src/ideas.ts:169-176`).
No route sets a repository or `run_as` on an existing task. So every CLI- or idea-created task
is repository-less, runs on the plane lane, and hits R2. The current working directory is not
inherited, and it should not be: the allowlist is the binding.

**Consequence for the two existing tasks.** Their `repo_path` and `run_as` are empty and immutable.
Neither can start on the current code and config by any route, even with
`--assistant personal-claude`. Executing *the existing* 1+1 task needs a code change (see §6).

## 2. Scope of affected paths

| Path | Lane, identity | Routes to | Composition | Start |
|---|---|---|---|---|
| Autopilot window item (`run_as = agent`, repository from `autopilot.repos`) | agent, `aos-agent` via `run-as-agent` | Claude only: Codex and ox-alpha are filtered "cannot launch as the agent user" (`router.ts:88`) | persists, full profile (28 of 28 persisted autonomous attempts are Claude) | works (G0, G15, `apa_a6a5d23d`) |
| CLI / idea task, no repository (both cases here) | plane, plane user | Codex whenever Claude shows any quota use (R1) | Codex: `policy_unenforceable`; Claude: would compose | 422 `no_repository` (R2) |
| API task with allowlisted `repoPath`, plane lane | plane, plane user | as above | Codex fails; Claude composes | Codex: route-only refused, 422; Claude: starts. Not exercised since 2026-11-06 (no plane-lane run since 2026-11-20) |
| API task with `repoPath` and `runAs: "agent"`, started by the owner | agent, `aos-agent` | Claude only | full profile expected | designed path (also MCP `mcp.runAs`), **never exercised outside the autopilot**: all 29 agent tasks in the DB are autopilot-owned |
| Scheduled user tasks without a repository | plane | either | skipped `no_repository` | refused (the 17 retro tasks) |
| Failover or handoff to Codex | any | Codex | `isolation_unavailable` (3 attempts, 2026-11-20) or `policy_unenforceable` | refused |

## 3. Claude versus Codex isolation compatibility

- **Claude Code: compatible.** It accepts all three approval modes (`runtime-kinds.ts:46`) and
  prepares a **full** profile: project settings only, a per-run plugin for skills, strict MCP, no
  claude.ai connectors, user `~/.claude` excluded (`provisioning.ts:207-257`). The reproduction
  shows it composes `isolated/full` at `prompt-on-escalation` for both cases.
  It is "fully enforceable" at the composition level. Host isolation is separate: it depends on the
  lane (next point).
- **Codex: not compatible with this workspace, by design.** It cannot honor `prompt-on-escalation`
  (no approval relay; it self-sandboxes with `approvalPolicy: never`), and its profile is partial
  by construction. Making it eligible would need either an `auto-approve` or `read-only` workspace
  policy, or `permitPartial`. Both loosen policy, so this report proposes neither. The reproduction
  also shows that `permitPartial` alone does not help: the approval mode still refuses it.
  Codex also lacks the `agentUser` manifest flag, so it cannot run on the agent lane at all.

## 4. Relationship to the Stage 4 evidence (G0, G21, autonomous runs)

The two lanes use different execution identities, so the evidence does not carry across.

- **G0 (provider path)** proved that `aos-agent`, launched through `run-as-agent`, cannot read plane
  files or reach plane listeners, and that its egress is limited to Anthropic. It covers the
  **agent lane only**. A plane-lane run executes as the plane user, which can read the plane's
  credential, config and database, and whose egress is open (the 2026-12-09 check: the plane user
  got 200 from a public host where the agent was refused).
- **G21 (repository path)** covers `accept-as-agent`, the acceptance step of autopilot items. It does
  not cover interactive runs.
- **Autonomous runs** (G15, `apa_a6a5d23d`, 28 persisted compositions) are all Claude, agent lane,
  repository-bound. None exercised the plane lane, a repository-less task, Codex composition or an
  owner-started agent-lane task.

So the blocker does not contradict any Stage 4 row. It sits in a path that Stage 4 never claimed.

## 5. Is interactive prompt execution supported today?

**No.** The approved V1 scope (`personal-daily-driver-v1-readiness.md`, final release gate) is "one
item per explicitly authorized window, launched directly". Direct interactive prompts are not in
it, and on the live config they cannot start (R2, R3). Nothing in the GO verdict should be read as
covering them.

## 6. Smallest safe remediation and rollback

Ordered so the 1+1 target comes first. None of these loosens isolation, permits partial or
ambient, or skips composition or confirmation.

**Step A, no code: prove the secure lane with a new 1+1 task.** Create a *new* task through
`POST /api/tasks` with goal `What is 1+1?`, `repoPath` set to the allowlisted
`/var/lib/aos/repos/ai-control-plan`, and `runAs: "agent"`. Routing then keeps only Claude, the
composition binds a full profile on a worktree, the run executes as `aos-agent` under the G0
boundary, and the owner confirms the composition digest at start. This needs the owner's approval
because it spends quota and creates a worktree and branch. It does not execute `AG-mxj1cfkd4`
itself, which cannot be bound (R3). Rollback: cancel the task; remove the worktree and branch.
Unknown until it runs: whether an owner-started agent-lane task passes every launch gate outside a
window. If it refuses, that refusal is itself the finding.

**Step B, code (Codex), fixes R1.** In `routeInputs`, when `composer.enabled`, always apply the
approval-mode filter (drop the `costPolicy || catalog || …` guard for that one check), and add a
fidelity filter: exclude a harness whose provisioning plan is `partial` when neither
`permitPartial` nor `permitAmbient` is set. Rank unknown quota after known quota in the `auto` rule
rather than as 0%. All three only remove candidates that would fail anyway. After this, both
existing tasks route to Claude, and the CLI preview shows a successful Claude composition and then
`no_repository`. Rollback: revert the commit; no migration.

**Step C, code (Codex), fixes R2 for the existing 1+1 task.** Let a revision bind to the kernel
scratch workspace of a repository-less task: a workspace identity of kind `scratch` keyed by task id
in `compositionUnbindable` and `persistRows`. The task keeps the plane lane, so its run executes as
the plane user. That is outside G0, so it needs the owner's explicit decision (§7). The safer
variant runs repository-less tasks on the agent lane with an agent-reachable scratch directory.
That is a host change (directory ownership) and belongs in Fable-reviewed host work. Rollback:
revert; the scratch identity is additive and leaves existing revisions alone.

**Step D, code (Codex), fixes R3 before the shell mission.** Add `--repo <alias>` (an `mcp.repos`
alias or an allowlisted path) and `--run-as agent` to `aos task new`, and require a repository on
`aos ideas create-task` for coding ideas. Then create a new, repository-bound task for the
Conversational AOS Shell. `AG-mxj12p8t3` cannot gain a repository, so its idea link and evidence
stay as recorded. Rollback: revert.

Order: A (operational proof) → B → C or a decision to retire repository-less interactive runs → D →
the shell mission as a new task.

## 7. Owner approvals needed

1. Start a new 1+1 task on the agent lane (Step A): quota spend, one worktree.
2. Whether interactive repository-less runs may execute as the plane user (Step C as written), or
   must run on the agent lane (a host change, Fable).
3. Whether the two existing tasks are cancelled once replacements exist (the evidence stays in the
   DB either way; attempt rows are immutable).
4. Merge of Steps B, C and D (normal review).
5. Not proposed, listed only because it was the obvious workaround: changing `approvalMode`, or
   setting `permitPartial` / `permitAmbient`. Each loosens the boundary, and this report recommends
   against all three.

## 8. Ownership

- **Claude, operational:** run Step A once approved (on the box), capture task, composition,
  run and result evidence, and record the acceptance verdict. Keep the docs and the matrix in step.
- **Codex, implementation:** Steps B, C and D, each with the regression tests below, on its own
  branch with disjoint files. B touches `apps/api/src/modules/router.ts` and its tests. C touches
  `orchestrator.ts`, `composer/service.ts` and `server.ts` (start route). D touches `apps/cli/src/*`.
- **Fable (review):** the plane-user-versus-agent-lane decision for C, and any host change.

## 9. Focused regression tests

- Present in this PR: `packages/core/test/composer/p0-daily-driver-policy.test.ts` pins stage 5
  under the live policy shape. Codex fails `policy_unenforceable` with all three filters for both
  cases, Claude composes `isolated/full`, and `permitPartial` alone does not rescue Codex.
- For B (`apps/api/test/router*.test.ts`): with `composer.enabled`, `prompt-on-escalation`, no
  `costRouting`, Codex carries `runtime cannot enforce prompt-on-escalation approval mode` and Claude
  is chosen. A partial-fidelity harness is excluded unless `permitPartial` is set. With Claude at
  55% and Codex unobserved, `auto` does not pick Codex for headroom.
- For C (`apps/api/test/composer-start.test.ts`): a repository-less task with `requireRevision`
  composes and persists a revision bound to its scratch identity, and preview and start agree on
  the first blocker.
- For D (CLI tests): `task new --repo` sends `repoPath`/`repo`, a non-allowlisted path is refused
  by the plane (403), and `ideas create-task` for a coding idea without a repository is refused
  client-side.
- Estimator (P1 below, `packages/core/test/run-estimate*.test.ts`): a cohort of `ENDED_ERROR` runs
  with no usage gives duration confidence `unknown`, not `medium`.

## 10. Updated V1 readiness

- **Autonomous (restricted V1 scope): unchanged, GO** for one directly launched item per authorized
  window. It is Claude-only on the agent lane, repository-bound, and covered by G0, G21 and the
  live window run.
- **Interactive (CLI or idea task started by the owner): NOT READY.** Repository-less tasks cannot
  start (R2, R3). Routing picks a candidate the composer must refuse (R1). An owner-started
  agent-lane task has never run. The plane lane's identity is outside G0.
- **Acceptance targets: both NOT PASSED.** Neither has run. Target 1 needs Step A (a new task) or
  Step C (the existing task). Target 2 needs Step D and a new, repository-bound task.

## P1 findings (estimator, intent, assets)

- **The estimator counts launch failures.** Both tasks used cohort `assistant+kind`, `personal-codex`
  general, 20 runs. All 20 are `ENDED_ERROR` with no usage, lasting at most 250 ms: 17 are the
  2026-11-10 `nightly retro` failovers and 3 are from 2026-09-15. `selectCohort`
  (`packages/core/src/run-estimate.ts:150`) excludes only `CANCELLED`, and duration confidence takes
  the cohort confidence even when no run has usage, so the live estimate reads duration 1/6/12 ms at
  **confidence medium**. Completion "within milliseconds" follows from this. Proposal: exclude runs
  that never acknowledged a provider start (or ended in error with no usage) from duration
  cohorts, and report `unknown` when nothing is left.
- **Complexity M is a constant, not a classification.** `intentStage` hard-codes `complexity: "M"`
  (`packages/core/src/composer/intent.ts:126`). The K20 proposal says complexity has no
  deterministic basis yet and should be absent. Proposal: show it as `unknown` in the CLI until a
  rule exists. A contract change (composition v1 requires S/M/L) lands here first, if wanted.
- **Unpinned model, unknown effort, no fresh quota** are reported correctly as missing evidence.
- **0 of 92 optional assets.** The workspace allowlist holds one skill (`maxSkills: 1`), so 91
  candidates are filtered `not_allowlisted` before tags are considered. A missing repository
  removes the repository domains from the tag match (`assets.ts:125`), so it lowers matches for
  coding tasks, but the allowlist is the dominant filter.

## P2: routing presentation

The CLI already labels K13 as shadow: `assistant default (K13 shadow suggests personal-claude/opus;
not applied)`. That is correct and not a routing defect. The routing defect is R1 (the approval
filter is skipped, and unknown quota ranks as headroom), not K13. A clearer label would say which
rule chose the assistant and that Codex won on unobserved quota.

## Step A result (2026-12-11)

Owner-run on the box at 15:04Z, output pasted in the project thread (no Claude host access). The
owner created a new task through `POST /api/tasks` with goal `What is 1+1?`, `repoPath`
`/var/lib/aos/repos/ai-control-plan` and `runAs: "agent"`, then ran `aos task route`, `compose` and `start`.

- Task `AG-mxj42pck5`. Routing decision #352 chose `personal-claude`; `personal-codex` was filtered
  "cannot launch as the agent user", as §2 predicted.
- Composition `CR-AG-mxj42pck5-1`: composed, `prompt-on-escalation`, provisioning `full` (isolated), profile
  `sha256:b02996b6...`. The owner started it with the previewed digest `sha256:3e5d1797...`.
- Run `es_d554feb0-...`: `provisioning.verified`, Claude Code 2.1.322 (`claude-opus-5-5`), answer "2", tokens
  8830 in / 130 out, `verification.result` passed (the three project checks were skipped for an agent task),
  profile disposed, task `COMPLETED`, run as agent.

**Verdict: PASS for the secure 1+1 path, on a new agent-lane task.** This was not the existing task
`AG-mxj1cfkd4`, which is still unstarted and cannot be bound (R3). It also does not show that Codex can run, that
a repository-less task can start, or that a plane-lane run works. Findings from the run: the composer chose
Opus by default for a trivial prompt (no complexity signal, K13 in shadow), and the CLI has no repository,
run-as or model flag, so the run needed a raw API call.

Updated §10: interactive execution works on the agent lane for an owner-created, repository-bound task started
through the API. It is still NOT READY through the CLI alone. Acceptance target 2 (the shell mission) has not run.

## Interactive acceptance (2026-12-12)

Owner-run on the box, output pasted in the project thread (no Claude host access), plane still on `1008f03`, CLI from a
worktree of `main` after #431-#436 merged.

- **`aos run`** (#434) drove two shell-mission attempts on the agent lane. Both reached the provider and edited files, then
  were cancelled at exactly 30 minutes (`DEFAULT_MAX_RUNTIME_MS`, `orchestrator.ts:282`): approval waits count against the
  wall clock, and the preview printed "Runtime cap: no cap". An earlier attempt failed at login (`aos-agent`
  Claude login expired; `platform.claude.com` reachable, so not the network table; owner re-logged in).
- **Work was recovered** from the task branch checkpoint (`183a7a2`) and finished by Codex as #436 (CI green).
- **`aos shell` live drive, 12:44Z:** a typed prompt `What is 1+1?` created task `AG-mxkep9pya`, previewed the route
  (Codex filtered "cannot launch as the agent user"), the composition and an advisory estimate, started only on `y`,
  streamed events, and ended `COMPLETED`, verdict passed, 6331 in / 97 out. `/status` and `/missions` worked.
- **Not exercised at 12:44Z:** `/help`, `/inbox`, an approval prompt inside the shell, the `!`/`$` refusal and `a <id>` re-route
  (covered by CI tests only).
- **After the redeploy to `8ffab5c` (12:55Z), second live drive, 13:02Z:** `What is 2+2?` created `AG-mxkfbnuk1`, `COMPLETED`, verdict
  passed, 6341 in / 135 out. The preview now shows the plane's own reasons for each refused candidate ("runtime cannot enforce
  prompt-on-escalation approval mode, profile is partial and partial is not permitted, cannot launch as the agent user"), the
  rule "observed quota headroom first", `Model: opus (default, no selection applied)` and `K13 suggests ... (shadow, not applied)`
  on separate lines. `/help`, `/inbox` and `/quit` ran. Still not driven live: an approval prompt inside the shell (a 2+2 needs
  none), the `!`/`$` refusal and `a <id>` re-route. The estimate still reads "run-in-window" for a task started at once.

**Verdict.** Acceptance target 1 (secure 1+1): PASS, twice (`AG-mxj42pck5`, `AG-mxkep9pya`), on new agent-lane tasks; the
two original tasks stay unstarted and unbindable. Acceptance target 2 (Conversational AOS Shell V1): built and merged,
core flow PASS live (twice, before and after the redeploy); an in-shell approval prompt, the `!`/`$` refusal and `a <id>` are not yet driven live. Interactive execution is READY on the agent lane for
repository-bound tasks, through `aos run` or `aos shell`, with these open items: the 30-minute limit is not shown and
counts approval waits; every tool call asks (no safe read-only auto-approve exists); the `aos-agent` login needs an
owner re-login when it expires; the event stream drops after about a minute and cannot be reattached.
