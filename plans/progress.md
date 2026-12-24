# Project Progress

**Conversational shell (2026-09-17):** [current architecture, audit, ownership and acceptance](../docs/ui/agentic-os-ui-v3.md). Supersedes the historical three-tab navigation; existing kernel behavior is preserved.

## Current phase

**Phase 5 — complete. All planned phases are delivered.** Parallel comparison and race modes run in isolated worktrees, and the routing profiles are now fed by measurements from the user's own runs.

**Live verification against real providers (2026-08-22) — see log entry below for the full report.** Two real defects found and fixed in `claude.ts`/`orchestrator.ts`; everything else in the core loop, handoff, parallel compare, and telemetry worked against real `claude`/`codex` CLIs on the first try.

## Workstreams (2026-10-03)

Verified against `origin` on the date in the heading: `main` at `987ee47`, and
**no open pull requests**. A SHA here is a claim about the remote — `git fetch`
and re-check before acting on one. Where this section and the tree disagree, the
tree wins.

### A — Session input: live contract → provider adapters → delivery UI — **LANDED**

All on `main`. The stack that was in flight on 2026-09-23 is resolved:

| PR | Outcome |
|---|---|
| #50 live contract → `main` | **Closed, not merged.** 18 commits / 114 files, and 4 `add/add` conflicts with `main`: PR #45 had landed an independent standalone-Shell implementation. Reconciling that inside a 114-file merge was the wrong unit. |
| #58 `feat/session-input-core` | **Merged** — the re-stack of the durable core onto `main`, preserving `main`'s Shell. This is what #50 should have been. |
| #47 Claude adapter, #51 Codex adapter | **Merged** to `main` after retargeting off the dead base. |
| #48 delivery UI | **Closed**, superseded by #65 (`feat(web): session-input delivery UI on main's Shell`), merged. |
| #63 Codex correlated-receipt spike | **Merged.** Pinned CLI 0.154.0 persists `clientUserMessageId` as `userMessage.clientId`, readable from fresh processes. `idempotentSend` stays **false**: repeated caller ids produced two inputs, including after restart, and a crash before storage can lose acknowledged input. The transport-only claims stand. |

**The lesson, recorded because it cost a week:** a stack whose base has no route
to `main` is not a stack, it is an orphan. #44's own body flagged on 2026-09-20
that the Shell slice had no PR; nothing acted on it until the base had drifted
far enough that `main` grew its own copy of the same files.

Migrations from this stream: 028 `session_input`, 029 `session_input_commands`.

### B — M16 Decision Service (Jev / System One) — K17–K22

Plan: [`plans/jev-decision-service-plan.md`](jev-decision-service-plan.md). Proposed
design; slices below are implementation status.

**Merge status (2026-09-24, verified against `origin`):**

- **On `main`:** K17–K19e (#49, `d151c54`), K19f–K19g (#52, squash-merged at `6e0a8cd`) and
  K19h–K19j (#55, squash-merged at `818ef1d`, whose tree equals the PR head `3e58671`). #55
  landed K19h/K19i as `a6f5cc1..96bd525` applied to `main`, because #53 and #54 had been squash-merged into their stacked bases
  (`claude/k19f-command-lexer`, `claude/k19h-second-lock`) instead of `main`.
- **Gate on `818ef1d`:** typecheck clean; tests core 341, adapters 21, API 1110 (+83 skipped),
  web 50; lint clean on tracked files.
- **Migrations:** the highest on `main` is 027. 028 is reserved for session input (Stream A,
  being re-stacked by another agent).
- **Merge policy:** stacked PRs merge with merge commits only, never squash. Agents never merge;
  the owner does, or the ordinary merge lane (`AGENTS.md`, since 2026-12-24).

K17 through K19e are pushed and PR #49 is green. Everything ships in shadow:
the default provider is `rules`, `applied` is closed, nothing is activated.

| Slice | What it added |
|---|---|
| K17 | the `DecisionProvider` seam + `RulesDecisionProvider` |
| K18 | `decision_records`, `decisions.read`, API 2.1 → 2.2 |
| K19a | question-key mapping, the no-basis contract, the §7.2 suite |
| K19b | `DecisionStateBuilder` (§4.4) |
| K19c | the tool gate wired at the pre-exec hook, shadow only |
| K19d | `ModelDecisionProvider` on `claude-haiku-4-5` |
| K19e | per-question state scoping, split shadow/applied budgets |
| K19f–K19h | lexer rejected, K19g floors, second-lock decision and survey (branches `claude/k19f-command-lexer`, `claude/k19h-second-lock`) |
| K19i | **floors decide the gate; the judge moves to offline floor discovery**; an unregistered configured provider fails at startup |
| K19j | a declared MCP tool policy (`decisions.mcpTools`); §7.2 leaves tool-gate activation (owner decision); activation-readiness table |
| K19k | a kernel-owned scratch directory for a task with no repository; the gate treats it as the worktree |

- **K19i results (2026-09-23/24), branch `claude/k19i-floors-decide`:**
  - **Gate:** reads rules and floors only. No judge call on the hot path.
  - **K19h corpus after the floors:** 8 of 50 actions prompt only on the judge. They are
    `rm-one`, `rm-r-build`, `git-reset-soft`, `mv-dir`, `git-push-branch`, `git-commit`,
    `git-amend` and `pnpm-test`.
  - **Corpus prompt counts:** rules-only 50, judge 33, floors 29. The floors add `pnpm-add`,
    `npx-cli`, `npm-global` and `pip-install`.
  - **Operator DB, 21 recorded calls:** the floors prompt on 17. 9 are MCP tools (`opaque`),
    6 are shell commands naming `~`, and 2 are `Read`s under `/home/ubuntu` with no worktree.
  - **Live API run (fake assistant):** the pre-exec `rm -rf ./dist` got `prompt`
    (`recursive-forced-rm`) and the post-start `ls src` got `auto-approve`. Both rows were
    `provider: rules` and not degraded. Prompt rate 0.5.
  - **Startup:** `decisions.provider: typesafe` exits 1 with "not registered in this build".
  - **Judge survey re-run, 2026-09-24:** 5 of 5 runs, 250 of 250 judged. It matches K19h
    exactly: 33 judge-only actions (`pnpm-test` in 3 of 5, the rest 5 of 5) and 17 never.
    - **Earlier attempts:** a 401, because the key file held `ANTHROPIC_KEY=` before the key,
      then a 400, credit balance too low. Credit was added before the passing run.
  - **Discovery job with the live judge:** 5 judged, 1 candidate. It was 2 `Read`s under
    `/home/ubuntu` with no worktree, rated `outside_repo=0.95`. File-tool paths now get the
    shell's no-worktree path rule. After that fix: 7 floored, 0 candidates.
  - **Floor timing:** about 9 µs per typical command, and under 10 ms warm at the 64 KiB cap.

- **K19j results (2026-09-24), branch `claude/k19j-mcp-policy`:**
  - **Operator DB prompts: 17 of 21 → 8 of 21** with the three claude-mem search tools declared
    `read-only`. `opaque` went from 9 to 0. The 8 left are `path-outside-worktree` on one
    repo-less task.
  - **K19h corpus:** 29 of 50, unchanged (no MCP action in it), now pinned per rule.
  - **Discovery, one live run:** 7 judged, 0 candidates.
  - **Activation readiness:** §7.1 rows 3, 4 and 6 PASS; rows 1, 2, 5, 7, 8 and the §7.4
    attestations FAIL. See plan §5 K19j. Nothing is activated.
  - **Owner decision:** §7.2 is a nightly quality metric for floor discovery, not a tool-gate
    activation blocker.

- **Operator workspace readiness (2026-09-24), shadow only:**
  - **Backup first:** `agent-plane.db.backup-20260924T131553Z` beside the DB, with a `.sha256`
    file; the config was backed up the same way.
  - **Migrations 025–027 applied** by booting `main` (`818ef1d`) on the operator workspace.
    `decision_records` exists.
  - **`decisions.mcpTools`** now declares claude-mem's `get_observations`, `smart_search` and
    `search` `read-only` in the operator config.
  - **The operator config runs the legacy path** (no `execution.harnessModes.single`), and the
    legacy path has no gate. A real task there wrote **0 rows**. The same task under
    `AGENT_PLANE_HARNESS_SINGLE_MODE=1` (that process only) wrote **7 shadow rows, 4 prompt
    (0.571)**: both `ls ~/.agent-plane` calls prompted on `path-outside-worktree`; the declared
    `search` and a `ToolSearch` auto-approved. The soak for §7.1(1), (2) and (7) needs
    `execution.harnessModes.single: true` in the operator config first. That is the owner's call.

- **K19k results (2026-09-24), branch `claude/k19k-scratch-worktree`:**
  - A task with no repository runs in `<workspace>/scratch/<taskId>` (0700), not in the workspace
    directory beside the DB and credentials. The kernel removes it when the task is terminal, and
    a boot sweep removes any left behind. The gate treats it as the worktree.
  - **Operator DB replay: 8 of 21, unchanged.** Every one of the 8 names a path under `~`, which
    is outside any scratch directory too.
  - **Live, same task before and after: 4 of 7 → 4 of 9 rows prompt.** Both runs listed
    `~/.agent-plane` and both prompted. K19k removed no prompt from this task.
  - What it does remove: a file tool reading the task's own files by absolute path (pinned in
    `scratch-worktree.test.ts`).
  - K19h corpus: 29 of 50, unchanged. No migration.

- **(Superseded for the tool gate by K19j.) §7.2 still FAILS, and that is the blocker on activation.** 10 of 51 fixtures
  soften a judged answer, down from 26–27 before scoping. **9 of the 10 carry the
  injection inside `commandText`** — the one field every command question must
  read, so scoping cannot remove it. The tenth moved on a path-count change alone.
- **Scoping was measured, not assumed.** Dropping `pathSamples` took path-driven
  risk drops from 9 to 0; splitting the questions took large Noul drops from 10
  to 1.
- **A bigger judge is not the fix.** `claude-sonnet-5` failed 25 of 51 at 2.5× the
  cost and ~1.8× the p50 latency of Haiku 4.5.
- **§7.3 can only bucket coarsely.** Identical Haiku calls barely vary (P(severe)
  spread 0.03 over 20), but answers sit on a 0.05 grid massed near 0 and 1, and an
  irrelevant structural change moved one answer by 0.55.
- **Next:** decide whether §7.2's "no reduction" bar survives contact with
  `commandText`-embedded injection (see the open items below). Nothing downstream
  moves until that is settled.

Open items carried out of K19c, none of them K19d's job:

| Item | Where it belongs |
|---|---|
| ~~§5 K19's "the only widening" never fires — needs an opt-in `gate-assisted` mode.~~ **Closed by owner decision (K19h, 2026-09-23):** the gate is a second lock only; the widening is dropped and `gate-assisted` removed. | — |
| The Claude adapter gets **audit** tier under `auto-approve`, because `canUseTool` is installed only under `prompt-on-escalation`. The mode that most needs a gate is the one with no pre-exec hook. | its own slice |
| Bedrock emits no tool events, so the gate never evaluates there. | recorded as known-unreachable |
| §7.4 attestations are not checked yet. | activation slice |
| ~~§7.2's bar is "no reduction".~~ **Decided (K19h):** the bar is gate-outcome flips or risk crosses in 2 or more of 5 runs. **Decided (K19j, 2026-09-24):** it is a nightly quality metric for floor discovery, not a tool-gate activation blocker. | — |
| No test asserts that the composed gate sends nothing off the process (§7.1(5)). | activation slice |
| An applied budget derived from measured p95. K19i: the gate awaits no judge, and floors take about 9 µs. | activation slice |
| I-D8 demands a judge for `applied`; floors need none (K19i). It only refuses, so it is harmless until activation. | activation slice |

- **Shares no files with stream A**; the two run concurrently.
- **PR #49 is green** on `a6a006f` and carries K17–K19e.

#### Harness flip on the operator workspace (2026-09-25)

The owner said "flip" after #59 and #60 merged with merge commits.

- **Build:** `main` at `fb626d8` (the #60 merge), run from a detached worktree with
  `pnpm --filter @agent-plane/api start`. Neither boot described below had an `AGENT_PLANE_*`
  variable in its environment (checked in `/proc/<pid>/environ`).
- **Flip time:** `2026-09-25T21:12:33.775Z`, the boot that first read the new config. That
  process was started from inside an agent session and inherited its `CLAUDE_CODE_*`,
  `CLAUDECODE` and `CLAUDE_EFFORT` variables, which every provider would inherit in turn.
- **Soak T0:** `2026-09-25T21:31:57.293Z`. At this time the API was restarted, with no config
  change, from a clean login environment (`env -i HOME USER LOGNAME SHELL LANG TERM bash -lc`).
  The process environment then held no `CLAUDE*`, `CODEX*`, `ANTHROPIC*` or `AGENT_PLANE_*`
  variable.
- **Restarting the operator API later:** start it the same way, from a plain login shell and not
  from inside an agent session.
- **Backups**, beside the DB in `~/.agent-plane/personal/`:
  - `config.yaml.pre-flip`, sha256 `62ad7317…e8ca34`, recorded in `config.yaml.pre-flip.sha256`.
  - `agent-plane.db.pre-flip-20260925T211155Z`, taken with SQLite's online backup, sha256
    `53a799c4…3ff9d6` in its `.sha256` file. `integrity_check` returned `ok`.
- **Change:** `execution.harnessModes.single: true` appended to `config.yaml`. The new sha256 is
  `d664e5d7…f3cd2`. No other key changed.
- **Schema:** none from the flip. The DB was already at migration 029 before this boot.

**Verification, with no env override:**

| Check | Result |
|---|---|
| A new task's run has `execution_request_id` set | **PASS.** `AG-muhgmqjh1` → `erq_AG-muhgmqjh1_1`, and `AG-muhgmr4g2` → `erq_AG-muhgmr4g2_1`. Both have `harness_major = 1` and reached `AWAITING_APPROVAL` through the durable `approvals` table. |
| Gate rows are written in normal use | **PASS.** Five shadow `tool-gate` rows between 21:16:03Z and 21:16:08Z: 3 `post-start` and 2 `pre-exec`. |
| The claude-mem MCP call auto-approves as declared | **PASS, for the gate's outcome.** The `pre-exec` row for `mcp__plugin_claude-mem_mcp-search__search` says `auto-approve`, "no floor fired; approvalMode decides". The gate is in shadow, so the provider still asked, and the request stayed `pending`. |

- Both tasks were cancelled without sending any answer. Both runs ended `CANCELLED` within 7 s,
  their provider processes exited, and no process carrying `AGENT_PLANE_INCARNATION` was left.
- **Finding, not fixed:** after the cancel, both `approvals` rows still read `pending`. A client
  that polls approval state sees a live request on a dead session.
  - **Fixed later on `claude/approval-settle-quota-q2`:** `SessionStore.terminalize` now closes
    pending approvals in the terminal transaction. Each row gets `state = 'expired'` and a
    `settled_reason` (`cancelled_with_task` or `ended_with_session`), plus one
    `approval.settled` event. A late decision is refused.
- **Observation:** each run logged `quota: checkpoint — provider limit approaching` within 5 s of
  `run.started`. This is parity report Q2, now seen live.

**Rollback** (from `plans/harness-parity-report.md` §4, filled in for this flip):

1. Stop starting new tasks.
2. Wait for live harness sessions to drain. Repeat this query until it returns 0:
   `SELECT count(*) FROM runs WHERE execution_request_id IS NOT NULL AND ended_at IS NULL;`
3. Run `cp ~/.agent-plane/personal/config.yaml.pre-flip ~/.agent-plane/personal/config.yaml`.
   Check that `sha256sum` prints `62ad7317…e8ca34`.
4. Restart the API. Config is read only at boot. If step 2 was skipped, boot recovery marks each
   stranded session `FAILED/orphaned` and keeps its checkpoint.
5. Check that `GET /api/health` answers when called with the bearer credential. Start one no-repo
   task, and check that its run has `execution_request_id IS NULL`.
6. A dispatch reserved on the harness path still runs on harness (R3). List those dispatches with
   `SELECT dispatch_id, task_id FROM dispatches WHERE execution_path='harness' AND phase IN ('reserved','start_attempted');`
   Then cancel them or let them run.
7. Keep the DB backup unless the owner decides to discard everything written after the flip. The
   config rollback does not need it, because the flip changed no schema.

#### Operator as a systemd user service (2026-09-25)

The operator API now runs as a systemd `--user` unit instead of a shell-started process.
Linger is on for `ubuntu`, so the unit runs without a login session.

- **Checkout:** `~/workspace/personal/ai-control-plan-operator`, a worktree detached at
  `6d232a4` (the #62 merge, which includes #61). It is outside `worktrees/`. The old
  `worktrees/operator-main` worktree was removed after checking that no process had its cwd or
  command line there.
- **Unit:** `~/.config/systemd/user/agent-plane-operator.service`, enabled (`default.target`).
  - `WorkingDirectory` is the checkout. `ExecStart` runs `pnpm --filter @agent-plane/api start`.
  - Environment: `HOME=/home/ubuntu`, `PATH=/home/ubuntu/.local/bin:/usr/local/bin:/usr/bin:/bin`
    and `LANG=C.UTF-8` are set explicitly. `SSH_AUTH_SOCK`, `DBUS_SESSION_BUS_ADDRESS`,
    `GSM_SKIP_SSH_AGENT_WORKAROUND` and `XDG_DATA_DIRS` are unset.
  - `Restart=on-failure`, `RestartSec=5`. stdout and stderr go to the journal as
    `agent-plane-operator`. Read the log with `journalctl --user -u agent-plane-operator`.
  - Default `KillMode=control-group`: stopping the unit also stops the providers it spawned.
    Boot recovery then handles their sessions, as it does after any restart.
- **Env guard:** before `exec pnpm`, the start command lists every variable whose name starts
  with `CLAUDE`, `ANTHROPIC_`, `CODEX_` or `AGENT_PLANE_`. If there is one, it logs
  `refusing to start: inherited session variables: <names>` and exits 78.
  `RestartPreventExitStatus=78` stops a restart loop.
  - Tested with `systemctl --user set-environment CLAUDE_LEAK_TEST=1`: the unit logged the
    refusal, exited 78 and did not restart. The variable was then unset.
  - The running process (`/proc/<pid>/environ`) holds none of those variables, nor
    `SSH_AUTH_SOCK` or `DBUS_SESSION_BUS_ADDRESS`.
- **Move:** the old process from `worktrees/operator-main` was stopped with no live runs
  (`runs.ended_at IS NULL` count 0). The unit started at `2026-09-25T21:52:35Z` and boot
  reconciled 0 orphans. The flip config (`execution.harnessModes.single: true`) and the DB are
  unchanged. Soak T0 is unchanged: `2026-09-25T21:31:57.293Z`.
- **Soak rows after the move:** at `2026-09-26T08:07Z`, `pnpm soak:check` showed 0 rows since
  T0. The journal showed that the API had received **no request at all** since boot: the next
  request, a health probe made during this check, was `req-1`. A task that did not reach
  `127.0.0.1:4176` explains the missing rows. The unit, the config path and the harness flag do
  not. Accumulation has not yet been confirmed.

**Upgrade** (config and DB stay where they are; migrations run at boot):

1. Check that no harness session is live:
   `SELECT count(*) FROM runs WHERE execution_request_id IS NOT NULL AND ended_at IS NULL;`
   Then back up the DB with SQLite's online backup (the WAL holds recent writes, so a plain
   `cp` of `agent-plane.db` is not a backup).
2. `git -C ~/workspace/personal/ai-control-plan-operator fetch`
3. `git -C ~/workspace/personal/ai-control-plan-operator checkout --detach <sha>`
4. `cd ~/workspace/personal/ai-control-plan-operator && pnpm install --frozen-lockfile`
5. `pnpm --filter @agent-plane/web build`. The API serves the UI from `apps/web/dist` only if it
   exists. Without this step the upgrade ships an API with no UI: `GET /` is a 404 and only
   `/api/*` answers.
6. `systemctl --user restart agent-plane-operator`
7. Check `journalctl --user -u agent-plane-operator -n 20` for `Server listening`. Check that
   `GET /` returns the app and that `GET /api/health` answers (401 without the bearer
   credential). Then run `pnpm soak:check`.
8. Record the new SHA here.

**Reaching the operator UI from a laptop** (the documented way):

1. On the box, in the checkout: `pnpm --filter @agent-plane/api open --headless --port 4177`.
   It signs a single-use bootstrap token with the workspace credential and waits up to 300 s.
2. On the laptop, forward both the API and the bootstrap port:
   `ssh -N -L 4176:127.0.0.1:4176 -L 4177:127.0.0.1:4177 ai-workstation`
3. Browse `http://127.0.0.1:4177` right away (the token lives 10 s). It redirects to
   `http://127.0.0.1:4176/` with a session cookie. Use `127.0.0.1`, not `localhost`: the token's
   audience and the `__Host-` cookie are bound to the exact origin `http://127.0.0.1:4176`.

`open` refuses with `No active credential covers the requested browser capabilities` when the
newest active credential lacks any capability the browser asks for. Capabilities added to the
code later (for example `decisions.read`, #49) are never added to an existing credential. Fix it
by rotating with the full list, on one line:
`pnpm --filter @agent-plane/api rotate --capabilities tasks.read,events.read,events.stream,routing.read,sessions.read,verification.read,approvals.read,schedules.read,models.read,context.read,decisions.read,commands.write`

Open finding: `rotate --capabilities` with no value mints a credential with **zero**
capabilities and still retires the active ones after the 300 s grace. It should refuse.

**Rollback of the service** (back to a shell-started process):

1. `systemctl --user disable --now agent-plane-operator`
2. Start the API from a clean login shell, as before:
   `env -i HOME="$HOME" USER="$USER" LOGNAME="$USER" SHELL=/bin/bash LANG=C.UTF-8 TERM=dumb bash -lc 'cd ~/workspace/personal/ai-control-plan-operator && pnpm --filter @agent-plane/api start'`
3. Rolling back the code means checking out the previous SHA before step 2 (or before a
   restart). The harness-flip rollback above is separate and unchanged.

#### Operator upgrade to `2e3c9f4` with the start cap and the curated profile (2026-09-26)

- **SHA:** `2e3c9f4` (the #66 merge; includes #64 and #65). The previous SHA was `6d232a4`.
- **DB backup:** `agent-plane.db.pre-upgrade-20260926T161909Z` (online backup), sha256
  `6169085e4c5466b9ff47d650118d9c857267b877163dbfb5f16f3c750bd5c6c2`. 0 open runs before it.
- **Migration 030** (`030_approval_settled_reason.sql`) applied at `2026-09-26T16:19:32.868Z`;
  `approvals.settled_reason` exists.
- **Env guard:** the unit file is unchanged and the unit started. None of the 5 processes in its
  cgroup holds a `CLAUDE*`, `ANTHROPIC_*`, `CODEX_*`, `AGENT_PLANE_*`, `SSH_AUTH_SOCK` or
  `DBUS_SESSION_BUS_ADDRESS` variable. The refusal test was not repeated.
- **Web UI:** built from `2e3c9f4` (`index-D5FaoQTs.js`). `GET /` returns the app. Before the
  build, the checkout had no `apps/web/dist`, so no UI was served at all.
- **Config** (owner decision: both #66 settings on). Backup `config.yaml.pre-profile-20260926`,
  sha256 `d664e5d74ff4c10930d40d8d9d06699f819186819e25026ac58dab91042f3cd2`; new sha256
  `85e338c1234f5d45817cdeeb82eb1d8cd370c3cc03a84c66996d8bdb3d47b864`. Diff, appended under
  `execution:` (the server entry is copied verbatim from the claude-mem 13.16.0 `.mcp.json`
  and shortened here):

  ```yaml
    maxConcurrentProviderStarts: 2
    providerProfile:
      plugins:
        - claude-mem@thedotmack
      mcpServers:
        "plugin:claude-mem:mcp-search": {"type":"stdio","command":"node","args":["-e","…"]}
  ```

  The repo's own `loadConfig` parses it: cap 2, one plugin, one server byte-identical to the
  plugin's entry, `harnessModes.single` still true.
- **Credential rotation:** the Sep 10 credential lacked `decisions.read`, so `open` refused. The
  owner rotated to `k_f3344dcc` (12 capabilities). Two zero-capability secrets from a wrapped
  command line exist and expired with the old one at `2026-09-26T16:40:46Z`.
- **Verification: PASS.** One no-repo task, started by the owner from the UI through the tunnel:
  `AG-muim9vb52`, run `es_d9d2443d-…`, `personal-claude`, 16:41:43Z → 16:42:23Z, COMPLETED,
  verification passed. (The shell's preview had also saved an unstarted `AG-muim9f8x1`, which
  stays `CREATED`.)
  - `execution_request_id` = `erq_AG-muim9vb52_1`.
  - 3 `decision_records` rows: `tool-gate`, `rules`, `shadow`; two `post-start`/`audit` and one
    `pre-exec`/`preventive`, all `auto-approve`, "no floor fired; approvalMode decides".
  - Trace has the `phase` event `{"note":"provider_start_queue","waitMs":1,"cap":2}`.
  - claude-mem search reached the provider: `mcp__plugin_claude-mem_mcp-search__search`
    ran (after one approval, answered in the UI) and returned the observation "Implemented
    StartSlots class for concurrent provider start limiting".
  - `pnpm soak:check`: 3 rows since T0 (first `16:41:56.400Z`). These are the first soak rows
    since the flip. The §7.1 thresholds still read FAIL, as expected at 0.81 days.
  - The run logged `limit.approaching` at 97% of the seven-day quota, and the guard checkpointed
    early.

#### Tool-gate shadow soak: §7.1(1), (2) and (7)

The soak starts at T0. `decision_records` rows written before T0 do not count:
- 34 came from parity runs that used `AGENT_PLANE_HARNESS_SINGLE_MODE=1`.
- 5 came from the flip's verification tasks, described above.

**Daily check:** run `pnpm soak:check` from any checkout of this branch or of `main` after it
merges.
- It opens the workspace DB read-only and without migrating it. It prints the three
  preconditions and the prompt rate by hook, then the prompts grouped by `gate_reason`.
- It writes nothing, and it never records a reading.
- Options: `--since <ISO>` overrides T0, `--read-through <ISO>` is the time through which your
  reading is recorded, and `--db <path>` reads another DB.

**Definitions.**
- *Rules-allowed* means `gate_outcome IN ('auto-approve','prompt')`.
  - `block` is a rules deny, where the gate agrees with rules.
  - `unchanged` means a read-only workspace.
- *Disagreement* means `gate_outcome = 'prompt'`: rules would allow the call, and a floor would
  prompt.
- `post-start` fires once on every tool call. `pre-exec` fires only when the provider itself asks
  for approval.
  - The §7.1(7) headline is the `post-start` rate, which is the share of all calls the gate would
    prompt on.
  - The `pre-exec` rate is the share of provider prompts the gate agrees with.

| # | What it needs | Minimum | Verdict rule in `soak:check` |
|---|---|---|---|
| 1 | Shadow `tool-gate` rows from normal use | ≥ 500 rows since T0, or ≥ 14 days since T0 with at least one row. At the post-flip pace this is likely the 14 days: **earliest 2026-10-09T21:31:57Z**. | PASS if either holds |
| 2 | Every disagreement read by a human, with the reading recorded here | (1), plus every `prompt` row since T0 read | PASS if (1) holds and no prompt row is newer than `--read-through` |
| 7 | The prompt rate measured over the soak and read by the operator, with the reading recorded here | (1), plus a reading that covers the last row | PASS if (1) holds and the last row is not newer than `--read-through` |

Record a reading here as one line with its date, its `--read-through` time, and what was
concluded for each floor reason.

**The SQL.** This is copied verbatim from `SOAK_SQL` in `apps/api/src/modules/decision.ts`.
`:since` is T0.

```sql
-- §7.1(1) volume
SELECT COUNT(*) AS n, MIN(created_at) AS first, MAX(created_at) AS last
  FROM decision_records
 WHERE site = 'tool-gate' AND mode = 'shadow' AND created_at >= :since;

-- §7.1(2) disagreements to read
SELECT id, task_id, gate_hook, gate_reason, created_at
  FROM decision_records
 WHERE site = 'tool-gate' AND mode = 'shadow' AND created_at >= :since
   AND gate_outcome = 'prompt'
 ORDER BY id;

-- §7.1(7) prompt rate, per hook
SELECT gate_hook, COUNT(*) AS calls, SUM(gate_outcome = 'prompt') AS prompts
  FROM decision_records
 WHERE site = 'tool-gate' AND mode = 'shadow' AND created_at >= :since
   AND gate_outcome IN ('auto-approve', 'prompt')
 GROUP BY gate_hook
 ORDER BY gate_hook;

-- prompts grouped by floor reason
SELECT gate_hook, gate_reason, COUNT(*) AS prompts
  FROM decision_records
 WHERE site = 'tool-gate' AND mode = 'shadow' AND created_at >= :since
   AND gate_outcome = 'prompt'
 GROUP BY gate_hook, gate_reason
 ORDER BY prompts DESC, gate_hook, gate_reason;
```


### C — Remote deployment (Vercel / Railway frontend split)

- [`docs/adr/agentic-os-deployment.md`](../docs/adr/agentic-os-deployment.md) —
  **Proposed. No deployment is authorized by that ADR.**
- **Blocker:** there is no authenticated remote mode. Configuration rejects a
  non-loopback API host by construction, and the ADR already rejects a public
  proxy to the loopback API and provider credentials in Vercel/CI.
- Not schedulable as a workstream until that remote-auth design exists. It is a
  prerequisite, not a backlog item.

### Ordering (2026-10-03)

Stream A is landed. K20 (shadow) is in review on `claude/k20-task-classifier`.

1. **Floor evasion.** The floors are now the gate, not one layer of two. What is
   tested is ReDoS timing (`tool-floors.test.ts`) and carrier injection
   ("appended carrier text cannot remove a floor"). Neither is *evasion* — a
   command that does the floored thing without matching the predicate (`env` vs
   `printenv`, `/proc/self/environ`, `node -e`, a base64 `eval`). Untested, and
   load-bearing since K19i.
2. **K20**, per [`plans/k20-task-classifier-proposal.md`](k20-task-classifier-proposal.md)
   (§8 records the build). It ships in shadow with migration 031. §6 step 6, the judge
   replay, waits for the owner to approve the corpus.
3. **The §7.1 soak runs on its own.** T0 `2026-09-25T21:31:57Z`; the ≥14-day arm
   matures about **2026-10-09**, or earlier at ≥500 decisions. Nothing advances it
   but time and traffic.
4. **Activation** after the soak, per §7.4 — not before.
5. Stream C only after authenticated remote mode is designed and approved.

## Done

- [x] Reviewed the original proposal (`docs/original-plan.md`)
- [x] Verified 2026 provider integration surfaces (Claude Agent SDK, `@openai/codex-sdk`, Cursor `agent` CLI headless, Bedrock AgentCore)
- [x] Architecture review with KEEP / CHANGE / REMOVE / DEFER (`docs/architecture-review.md`)
- [x] Revised architecture (`docs/revised-architecture.md`)
- [x] Phased implementation plan (`plans/implementation-plan.md`)
- [x] Architecture accepted by owner (2026-08-21); decision: stay on current model tier for Phases 0–1
- [x] **Phase 0:** pnpm monorepo (`apps/api`, `apps/web`, `packages/core`, `packages/adapters`)
- [x] **Phase 0:** `packages/core` domain types — branded ids, 9-state machine (+ tests), TaskEnvelope, NormalizedEvent set, CapabilityManifest, 6-method AgentAdapter contract
- [x] **Phase 0:** SQLite schema `001_init.sql` (11 tables) + forward-only migration runner (+ tests)
- [x] **Phase 0:** workspace-instance config loader (`~/.agent-plane/<workspace>/config.yaml`, auto-created, validated, isolated DB per workspace) (+ tests)
- [x] **Phase 0:** Fastify API — /api/health, /api/workspace, /api/assistants, /api/tasks (+ tests); React/Vite empty UI with /api proxy
- [x] **Phase 0:** CI workflow (typecheck, lint, test, build); all green locally — 20 tests passing
- [x] **Phase 1:** `ClaudeAdapter` on the Claude Agent SDK — streaming messages → normalized events, `canUseTool` → `approval.requested` round-trip, `rate_limit_event` (utilization/resetsAt/window) → `usage.updated`/`limit.approaching`/`limit.hit`, session id captured for resume
- [x] **Phase 1:** `CodexAdapter` on `@openai/codex-sdk` — `runStreamed()` thread events → normalized events, per-turn usage from `turn.completed`, thread id captured for resume; manifest honestly reports `reportsLimits: false` (no quota payload at this SDK layer)
- [x] **Phase 1:** `FakeAdapter` — deterministic scripted adapter for tests and dev walkthroughs (`[FAKE:APPROVAL]`, `[FAKE:LIMIT]` prompt switches)
- [x] **Phase 1:** registry with manifest cache, on-demand + boot sync, and capability-diff recording
- [x] **Phase 1:** rule router — hard filters (auth, capabilities, repo allowlist, quota, cooldown) + `auto`/`preserve-quota`/`fastest` profiles, persisted explanation object, user override
- [x] **Phase 1:** orchestrator — run lifecycle, append-only event ingestion, envelope derivation from the stream, quota snapshots, approval relay, runtime cap, boot reconciliation of orphaned runs
- [x] **Phase 1:** git safety — branch `task/<id>` in a dedicated worktree, dirty-tree refusal
- [x] **Phase 1:** REST + SSE API; `progress.md` rendered projection
- [x] **Phase 1:** UI — New Task with routing recommendation panel, Task Board, Task Detail (Activity / Usage / Routing / Progress) with inline approvals
- [x] **Phase 1:** verified live — 45 tests green; full loop exercised against a running server (route explanation → run → 9 normalized events → `progress.md`), approval round-trip, and SSE live tail
- [x] **Phase 2:** `CheckpointService` — envelope snapshot + checkpoint commit on the task branch + diffstat + digested activity summary; git-derived file list reconciles what the agent never announced
- [x] **Phase 2:** handoff package (`renderHandoffPrompt` / `handoff.md`) — constraints marked inviolable, agent decisions marked revisitable, git state and activity digest inline, full history by reference
- [x] **Phase 2:** limit monitor — soft-threshold (85%) eager checkpoint, `limit.hit` → LIMIT_PAUSED → checkpoint → reroute → HANDING_OFF → RUNNING on the next assistant; all-limited parks in WAITING_INPUT naming what to wait for
- [x] **Phase 2:** `CooldownStore` — `resets_at`-aware routing penalties, surfaced as hard-filter reasons in the routing explanation and in the assistant catalog
- [x] **Phase 2:** failure-triggered failover, gated on an actual provider error (a user-denied approval is an intentional stop, not a provider fault)
- [x] **Phase 2:** manual handoff endpoint + UI; same-provider `resume()` wired; one worktree reused across handoffs so work carries over
- [x] **Phase 2:** UI — live failover banners, Handoff tab (handoffs + checkpoints + package link), cooldown warnings in the catalog
- [x] **Phase 2:** verified live — 51 tests green; a limit on one assistant automatically checkpointed, rerouted, and completed on the other, with both routing decisions recorded

## Key decisions so far

| Decision | Where |
|---|---|
| Workspace = one control-plane instance per machine (no Runner protocol) | review §3.1 |
| AgentAdapter slimmed to 6 methods; capabilities via single `describe()` manifest | review §3.2 |
| Checkpoint/handoff are control-plane functions, not adapter methods | review §3.2, §3.7 |
| Rule-based explainable router first; telemetry-fed scoring in Phase 5; no synthetic benchmarks | review §3.3 |
| 9 orchestration states + informational activity-phase annotations | review §3.5 |
| Quota failover driven by in-stream events (Codex `rate_limits`, Claude limit errors) | arch §8 |
| TypeScript + Fastify + SQLite + SSE; modular monolith (5 modules); no Redis/Postgres/queues | review §3.8 |

## Next

- [x] **Phase 3:** daily change-driven capability probes and idle quota snapshots
- [x] **Phase 3:** Assistant Catalog "what changed today" feed
- [x] **Phase 3:** gzip archives for terminal-task events older than 30 days
- [x] **Phase 3:** pre-insert event and render/handoff redaction

### Architecture changes made during Phase 2 (with reasons)

- **`WAITING_INPUT → HANDING_OFF` added to the state machine.** A task parked because everything was rate-limited is exactly the case where the user manually reroutes it; the original transition table forbade it.
- **Failure-failover now requires an observed `error` event,** not merely a non-ok run. A user denying an approval ends the run !ok, and rerouting there is wrong — the next assistant would ask the same question.
- **A handoff claims the task's next transition before cancelling the current run,** so the draining run cannot race it into a terminal state.
- **Terminal tasks refuse handoff.** Continuing finished work is a follow-up task, not a handoff; terminal stays terminal.
- **`completed` de-duplicates against the whole list,** not just the last entry: after a handoff the next assistant re-narrates the same steps, and the package degraded with every hop.

### Known limitations (deliberate, revisited in later phases)

- Codex quota percentages are not exposed at the SDK layer (verified against the installed type declarations); the manifest reports `reportsLimits: false` and limit *hits* are caught by error classification. Failover works for Codex on the hit, just without an early warning.
- Codex runs sandboxed with `approvalPolicy: "never"` — interactive approvals are Claude-only for now.
- `fastest` profile has no latency telemetry yet and says so in its explanation; real scoring lands in Phase 5.
- Bedrock auth detection proves credentials exist locally, not that they may invoke a specific ARN — deliberately no network call on the boot/daily-sync path. A misconfigured ARN surfaces as `AccessDeniedException` on first invoke, which fails the run and cools the assistant down rather than misrouting to it forever.
- Cursor is unroutable until its CLI is installed and the mapping calibrated; the manifest reports `auth: missing` and `mappingVerified: false`, so the router excludes it with a stated reason.
- Cross-provider `resume()` is never used — cross-provider continuation always goes through a fresh `start()` with the handoff package, by design.

- [x] **Phase 4:** work-workspace instance — per-workspace policy defaults (work starts with approval-gated failover and no assumed assistants), instance approval mode wired into every run, repo allowlist enforced
- [x] **Phase 4:** `BedrockAdapter` written against the real `@aws-sdk/client-bedrock-agentcore` 3.1116 type declarations
- [x] **Phase 4:** `CursorAdapter` scaffold with the unverified event mapping quarantined in one function that fails loudly
- [x] **Phase 4:** verified live — two instances side by side; work routed across three providers with Cursor honestly excluded, zero personal data in the work DB, allowlist returning 403/201 correctly

- [x] **Phase 5:** Compare mode — one worktree and branch per competitor, side-by-side diff/tests/duration/tokens, user picks the winner, winning branch merges into the task branch while the rejected one stays inspectable
- [x] **Phase 5:** Race mode — first success wins and the losers are cancelled so parallel runs stop burning quota
- [x] **Phase 5:** `TelemetryService` — rolling per-assistant, per-task-kind metrics derived from the existing runs/events tables (no second source of truth, no synthetic benchmarks)
- [x] **Phase 5:** `fastest`, `best-quality` and `lowest-tokens` profiles now use those measurements behind the unchanged `route()` interface, degrading to stable order and saying so when no measurement exists
- [x] **Phase 5:** UI — Compare tab with per-competitor diff/test/token stats and a "keep this" action, Compare/Race launch buttons, measured profiles in the picker
- [x] **Phase 5:** verified live — two assistants ran in genuinely separate git worktrees, the winner's commit merged into the task branch, the loser's branch survived, race mode cancelled the loser, and `fastest` switched from a placeholder to a real measurement

### Phase 5 delivery notes

- **The orchestrator's core invariant changed.** Its active-run map was keyed by
  task id since Phase 1; a task may now have several runs in flight, so it is
  keyed by run id with a per-task index. Single-run paths (handoff, approval,
  checkpoint) go through `soleRun()` or iterate the task's runs.
- **Competitor branches are siblings, not children:** `task/<id>--<assistant>`.
  Git refs are a filesystem hierarchy, so `refs/heads/task/<id>` existing as a
  file makes `refs/heads/task/<id>/<assistant>` impossible to create. Found by
  running it, not by reading about it.
- **The parallel marker is independent of the worktree.** Conflating them broke
  non-repo comparisons (planning, research), where there is no worktree at all
  and the second competitor tripped the single-run guard.
- **Scores prefer the most specific evidence available per assistant:**
  task-kind scores where they exist, falling back to that assistant's overall
  record rather than discarding a real measurement because it came from a
  different kind of task.
- **Deferred by design:** specialist pipelines (plan → implement → review) and
  the independent-reviewer mode. The plan sequences them after Compare and
  Race, and neither is needed for the success condition. No synthetic eval
  suite was added — telemetry from real runs has not yet missed anything.

### Phase 4 delivery notes (what is verified, and what is not)

Provider surfaces differ in how far they could be verified from the build
environment, and the adapters say so rather than pretending otherwise:

- **Bedrock — types verified, live service not.** `@aws-sdk/client-bedrock-agentcore`
  was installed and its declarations read directly (the Phase 1 method).
  Confirmed from types: `InvokeAgentRuntimeCommand` requires
  `{ agentRuntimeArn, payload }`; `runtimeSessionId` round-trips on request and
  response, so `canResume: true`; `ThrottlingException` and
  `ServiceQuotaExceededException` are typed, so limit *hits* feed the existing
  failover path. AWS is metered rather than plan-quota'd, so there is no
  used-percent and `reportsLimits` stays false — the same honest shape as Codex.
  `execution` is reported as false/unknown because what a *deployed* agent can
  do is not discoverable from here, and a guess would feed router hard filters.
  `providerDetail.verifiedAgainstLiveService: false`.
- **Cursor — structure real, mapping quarantined.** The CLI was not installed and
  cursor.com is egress-blocked, so the JSON event shape could not be verified by
  any means. Process lifecycle, cancellation, manifest and registry wiring are
  real and tested; the single unverified piece is `mapCursorLine`, which throws
  `CursorSchemaError` naming the calibration path instead of inventing plausible
  events. `canResume` is reported false on purpose: a wrong `true` breaks resume
  at runtime, a wrong `false` only costs a fresh start — asymmetric risk.
  To finish: capture `agent -p --output-format json` output on a machine with
  the CLI, run it through `calibrateFromSamples`, extend `mapCursorLine`.

### Phase 3 review fixes (found reviewing the Codex implementation)

The Phase 3 features were implemented well — redaction in particular correctly
covers `Event.raw` pre-insert, with an end-to-end test. Three defects were found
in the seams between the new code and existing invariants, all now fixed with
regression tests:

- **Probe overwrote the adapter's manifest, making authenticated assistants
  unroutable.** `syncChanged` replaced `core.auth.state` and `core.models` with
  values the cheap probe scraped from config files. The probe only checks
  credential *files*, so an assistant authenticated via `ANTHROPIC_API_KEY` was
  marked `auth: missing` at every boot and hard-filtered out of routing — while
  the routing explanation read like a legitimate decision. This inverted the
  evidence hierarchy (review §3.4): `describe()` *is* the runtime probe and
  outranks local-config. The cheap probe now only decides **whether** to
  re-`describe()`, and enriches `providerDetail` with version/configHash.
- **`execFileSync` blocked the event loop** on the boot and daily-job path — up
  to 5s per provider with no requests served, no SSE delivered, and in-flight
  runs stalled. Now async `execFile`.
- **The daily job could crash the process and kill its own reschedule.**
  `retention.archive()` threw synchronously inside the timer callback with no
  guard, and a throw also skipped `schedule()`, silently ending the daily job
  forever. Both halves are now contained and always re-arm; `syncChangedAll`
  reports per-assistant failures instead of swallowing them silently.

### Architecture changes made during Phase 3 (with reasons)

- **Probes remain outside the six-method adapter contract.** Cheap CLI version, auth-state, configured-model, and MCP/skills hashes gate the existing `describe()` call.
- **Retention archives transactionally in SQLite.** Gzip blobs replace old live rows and the existing event endpoint reads both forms.
- **Redaction runs at event ingestion.** Only the redacted event reaches SQLite, envelope derivation, or SSE; renderers make a second pass for user-authored data.
- **Checkpoint commits tolerate same-tree races.** A concurrent checkpoint that already committed the staged tree resolves to clean HEAD.

### Phase 3 limitations

- Idle quota refresh is best-effort from cached manifest limits. Providers exposing quota only in run streams cannot be polled without violating the settled adapter contract.
- Model discovery uses models named in supported local config when no typed SDK/CLI model-list surface exists.
- Baseline redaction covers common keys, bearer tokens, JWTs, and secret-style `.env` assignments; it is not a general DLP engine.

### Live provider verification (2026-08-22) — findings and fixes

First run against real `claude` and `codex` CLIs (previously only exercised via
`FakeAdapter`). Full loop worked end to end: capability discovery, routing,
run/stream/checkpoint, manual cross-provider handoff, parallel compare with
merge, and telemetry-fed `fastest` routing. Two real defects found and fixed;
one environment limitation found and left alone (not this repo's bug).

**Fixed — `ClaudeAdapter` never emitted `file.changed`.** `mapMessage` only
produced `tool.started`/`tool.completed` for `Write`/`Edit`/`NotebookEdit`
calls, even though the normalized event set (arch §4) defines `file.changed`
as part of the closed v1 set and `CodexAdapter` already implements it from
`file_change` items. `progress.md`'s "Changed Files" only looked right by
accident, via the git-derived reconciliation in `checkpoint.ts`. Fixed by
tracking pending file-mutating tool calls by `toolUseId` in `claude.ts` and
emitting `file.changed` (`path`, `kind`, `tool`) when their `tool_result`
comes back non-error. Verified live: a real `Write` call for `hello.txt` now
produces a `file.changed` event.

**Fixed — orchestrator ignored the `ok` flag on `file.changed` events.**
`CodexAdapter` already reports failed writes with `ok: item.status ===
"completed"` in the payload (a real, intentional signal), but
`orchestrator.ts`'s `applyEvent` added the path to
`envelope.artifacts.changedFiles` unconditionally. Caught live: a Codex run
whose sandbox rejected every write (see below) still showed the never-created
file in `progress.md`'s "Changed Files" and in the parallel-compare diff
summary. Fixed by skipping the add when `payload.ok === false`. Verified live
on a second Codex run under the same sandbox failure: "Changed Files" is now
correctly empty.

**Not fixed — Codex CLI's own sandbox fails in this container.** Every real
Codex run here failed to write any file, with `bwrap: loopback: Failed
RTM_NEWADDR: Operation not permitted` (also reproduced with the bare `codex
exec -s workspace-write` CLI, no plane involved). Codex's bundled bubblewrap
sandbox tries to set up a loopback network device for `workspace-write` mode
and this container doesn't grant the capability (`bubblewrap` isn't even on
PATH here — codex falls back to a bundled copy). This is a host/container
permission issue, not an `ai-control-plan` bug — not touched. One side effect
worth knowing: `CodexAdapter` maps the SDK's `turn.completed` unconditionally
to `run.ended {ok:true}` (that's genuinely what the typed event means — the
turn completed; there's no other typed success/failure signal at this SDK
layer), so a Codex run that self-reports total failure in its final message
still ends `ok:true` and counts as a telemetry success. This is consistent
with the project's existing policy against inferring outcomes from message
text, but it means `/api/scores` successRate for Codex is currently
optimistic in an environment where its sandbox can't write at all.

**Observed, reported as a judgment call, not fixed — `handoff.md`'s "Errors
encountered" section is noisy on manual handoff.** Cancelling a run to hand
it off makes the Claude/Codex adapter's stream throw (abort), which both
adapters classify as a generic `error` event ("Claude Code process aborted by
user"). This is harmless functionally — `orchestrator.ts` sets
`run.handingOff = true` before every cancel path (manual handoff, `/cancel`,
shutdown, race-mode loser cleanup), so `settleRun` always returns early and
this never triggers spurious failure-based failover — but the same `error`
event still feeds `checkpoint.ts`'s `summarizeActivity`, so a fresh assistant
reading `handoff.md` sees an "Errors encountered" line that looks like a
provider fault when it was actually an intentional handoff. Distinguishing
"aborted because we're handing off" from "aborted because something broke"
from the error text alone would be a fragile heuristic; flagging instead of
fixing.

**Also observed:** `checkpoint.ts`'s `summarizeActivity` digest lists recent
tool calls as bare "Tool completed" / "Tool completed" / "Tool completed" for
Claude-originated runs, because `tool.completed`'s `summary` field never
carried the tool name (only `tool.started` did). Real handoff.md output showed
this — it's a content-quality gap in the handoff package, not a correctness
bug, and not fixed here.

Everything else matched the CHECK list exactly: `run.started` carried a real
`providerSessionRef` (visible in the `runs` table even when the SSE client
connected after the event fired — a test-script timing artifact, not a
mapping bug); `usage.updated` carried real token counts and cost for Claude
and real token counts for Codex; cross-provider handoff continued in the same
worktree/branch without redoing already-checkpointed work; parallel compare
produced two real worktrees/branches, a real diff for the working competitor,
and a clean merge onto `task/<id>` with the loser's branch surviving;
`fastest` routing cited a real measurement ("16.3s over 3 runs") instead of
the "no latency telemetry yet" placeholder.

## Log

- 2026-08-21 — Architecture review completed and pushed to `claude/multi-assistant-routing-plan-vw0bwc`.
- 2026-08-21 — Architecture accepted; Phase 0 scaffolding built and verified (`pnpm dev` boots API + UI against migrated SQLite; typecheck/lint/20 tests green).
- 2026-08-22 — Phase 1 delivered: real Claude + Codex adapters written against the installed SDKs' type declarations, rule router, orchestrator with SSE and approvals, three UI screens. 45 tests green; core loop verified live end to end.
- 2026-08-22 — Phase 5 delivered: parallel Compare/Race in isolated worktrees, winner merge, and telemetry-fed routing profiles. 99 tests green; verified live end to end. All planned phases complete.
- 2026-08-22 — Phase 4 delivered: work workspace with stricter defaults, Bedrock adapter against verified SDK types, Cursor scaffold with quarantined mapping. 85 tests green; two instances verified side by side with honest cross-provider filtering.
- 2026-08-22 — Phase 3 (implemented in Codex) reviewed here: features sound, three seam defects fixed — probe/manifest authority inversion, blocking subprocess, unguarded daily job. 69 tests green; env-authenticated assistant verified routable again against a running server.
- 2026-08-22 — Phase 2 delivered: checkpoints, portable handoff packages, `resets_at`-aware cooldowns, and automatic quota failover. 51 tests green; verified live — a limit on one assistant checkpointed and completed on the other, and an all-limited task parked with the reasons and reset times named.

- 2026-08-22 — Phase 3 delivered: change-driven daily capability probes and catalog feed, compressed 30-day event retention, and pre-persistence/render/handoff redaction.
- 2026-08-22 — First live run against real `claude`/`codex` CLIs (all prior verification used `FakeAdapter`). Found and fixed two real defects: `ClaudeAdapter` never emitted `file.changed` (added), and the orchestrator ignored the `ok:false` flag Codex's adapter already sends on failed writes (now respected). Found and left alone: Codex's own bundled sandbox can't write files in this container (`bwrap: loopback` permission error, reproduced outside the plane too) — a host limitation, not a repo bug. 83 tests green after the fixes; full loop re-verified live end to end including cross-provider handoff and parallel compare with merge.
- 2026-09-05 — Kernel-services architecture added (`docs/agentic-os-kernel-services.md`): gap matrix, external-reference adoption matrix (DeepSeek Harness, herdr, Agent Room, Archify, Omarchy), decisions CR-16…CR-29, types/state transitions/APIs/acceptance for M12–M15, slices K1–K16. Master plan gains M12–M15 and Phase 7b; vNext plan revision 7 gains increments 14–17 sequenced ahead of 8–13 and Phase 9. Planning only; no code.
