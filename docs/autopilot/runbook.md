# Autopilot operator runbook

How itay runs the autopilot day to day: set it up, open a window, start it, watch it, stop it, and
clear whatever it leaves for a human. Design: `docs/agentic-os-auto-copilot-plan.md` (§C.2 attempts,
§C.0 who may do what). Backup and restore have their own page, `restore-runbook.md` (added by
PR #188); host setup is `setup/README.md`.

Conventions. Every command runs on the box, as the plane user. The API is loopback only
(`<port>` is the plane's port; 4176 on the reference box). `$OP` is the `autopilot.operate`
secret, typed with `read -rs OP` and never put in a file, a log or this repo. `$CRED` is an
ordinary credential: `tasks.read` for reads, `commands.write` for `stop`. Calls look like
`curl -s -H "Authorization: Bearer $OP" -H 'content-type: application/json' -d '{...}' localhost:<port>/api/autopilot/...`.

## Who may do what

| Action | Route | Needs |
|---|---|---|
| Read state, attempts, publications, externals, report | `GET /api/autopilot`, `/publications`, `/externals`, `/report`, `/restore` | `tasks.read` |
| Stop (`now` or `drain`) | `POST /api/autopilot/stop` | `commands.write` |
| Close, settle or reopen the workspace (guarded server only) | `POST /api/admission/close`, `/settle`, `/reopen` | `workspace.control` (the workspace secret only) |
| Start, release, windows, attestation, dispatch, requeue, resolve a publication or external, restore reconcile/report | the other `POST` routes | `autopilot.operate` (the operator secret only) |

Stopping is always allowed and starting is not, on purpose.

### Close and reopen the workspace

**On in production since 23 December 2026.** A plane whose `apps/api/src/index.ts` passes `guarded: false`
does not enforce any of this and answers 404. For an upgrade, see
[first-upgrade-procedure.md](first-upgrade-procedure.md), "Later upgrades".

```sh
pnpm --filter @agent-plane/api rotate-workspace      # once, in your own terminal: prints the secret once
read -rs AOS_WORKSPACE_SECRET && export AOS_WORKSPACE_SECRET
pnpm --filter @agent-plane/api workspace close --minutes 30 --reason upgrade
pnpm --filter @agent-plane/api workspace status      # the position, what still runs, what a reopen starts
pnpm --filter @agent-plane/api workspace reopen --seen <position> --reason upgrade-done
```

New work is refused as soon as the close begins. Running sessions go on. Exit code 3 means that the
time is up and the listed work still runs: wait longer with `workspace wait --minutes N`, or cancel
those tasks and run `wait` again. A close drains the Autopilot, and a reopen does not start it.

The first time, with the plane stopped, `workspace initialize --reason first-setup` creates the state,
closed. Start the plane, read `status`, then reopen. A plane that finds the state missing, damaged or
sealed starts nothing and answers only `status` and a few reads.

A restart never opens or finishes a close. After a crash, restart or cancel each task that `status`
lists, then run `wait`: a cancel takes up to a minute to settle. A database restored while the workspace
was open comes back closing, so run `wait`, look at `status`, and reopen it yourself.

## 1. One-time setup (box, itay)

1. Host: `setup/README.md` ("Apply"): `sudo ./aos-setup --no-net`, then `sudo ./aos-setup`, then
   `sudo /usr/local/lib/aos/aos-status` must print `ok` on every line. Restart the plane's user
   manager if `ubuntu` was just added to group `aos`.
2. Operator secret: `pnpm --filter @agent-plane/api rotate-operate -- --hash sha256:<hex>`
   (secret made on your own device) or without `--hash` to print one once. Never from an agent session.
3. `<workspace>/config.yaml` needs all of these before a start is accepted. `GET /api/autopilot`
   lists the ones missing under `settings`; a start names the first as `setting`.
   - `execution.harnessModes.single: true`, `execution.agentUser: {}`
   - `composer.enabled: true` and `composer.requireRevision: true`
   - `scheduler.resources: { oci-heavy: 1 }` and `scheduler.admission.oci-heavy: {}` (without
     admission every launch is refused `host_busy`)
   - `autopilot.repos`, `autopilot.backlogRepo` and `autopilot.github.tokenFile` (a 0600 file of the
     plane user). Without them the dispatcher selects nothing and `dispatcher.problems` says why.
   - Optional: `autopilot.heartbeat: { urlFile, intervalMs }` (section 5), `autopilot.backup`
     (restore runbook), `autopilot.approvalMode` (default `auto-approve`).
4. Add the dead-man's-switch check (section 5) and keep a backup before the first window.

## 2. Open a night

1. Billing attestation (D-13). Re-do it before it expires, every `attestationMaxAgeDays` (30):

   ```sh
   curl -s -X POST -H "Authorization: Bearer $OP" -H 'content-type: application/json' \
     -d '{"extraUsageOff":true,"autoReloadOff":true}' localhost:<port>/api/autopilot/attestations
   ```

   Do it only after you checked in the Claude account that both are off. Anything else is
   recorded and admits nothing.
2. A window. Times are ISO instants; it must end in the future, must not overlap another, and
   `maxItems` defaults to `autopilot.itemsPerWindow` (3). A launch needs at least `minSliceMs`
   (10 min) left, and a session's deadline is `graceMs` (2 min) before the close.

   ```sh
   curl -s -X POST -H "Authorization: Bearer $OP" -H 'content-type: application/json' \
     -d '{"opensAt":"2026-11-18T23:00:00Z","closesAt":"2026-11-19T05:00:00Z","maxItems":3}' \
     localhost:<port>/api/autopilot/windows
   ```

3. Check, then start:

   ```sh
   curl -s -H "Authorization: Bearer $CRED" localhost:<port>/api/autopilot     # settings [] , billingAttestation.current true, dispatcher.problems []
   curl -s -X POST -H "Authorization: Bearer $OP" localhost:<port>/api/autopilot/start
   ```

   A `409 autopilot_start_refused` names the `setting` to fix. After a restore the same refusal
   asks for `restore.reconcile` or `restore.report` (restore runbook).
4. Optional: `POST /api/autopilot/dispatch` runs one dispatcher tick now. The timer ticks every
   `dispatchIntervalMs` (60 s) and on every start, release, window change, resolve and settle.

The dispatcher takes the first `queued` or `retryable` item of `docs/progress/backlog.yaml` at a
freshly fetched `origin/main` whose lane is `oci-loop`, is `night: true`, whose repo is in
`autopilot.repos` and whose dependencies are merged, and only while running, inside an open window
with charges left, with a current attestation.

## 3. Watch

- `GET /api/autopilot`: `status` (`stopped`, `draining`, `running`), `stopReason`, the open
  `window` and its `charged`, `nextWindowOpensAt`, the current `attempt`, `billingAttestation`,
  `settings`, `dispatcher`, `restore`.
- Attempt states (§C.2.1). In flight: `reserving`, `admitted`, `running`, `suspended` (cut by the
  window or by a restore, resumes in a later window), `settled`, `accepting`, `accepted`,
  `publishing`, `publish_uncertain`. Final: `published` (a draft PR exists), `closed`, `failed`,
  `blocked`, `cancelled`, `conflict`, `external`.
- A parked task waits in `WAITING_INPUT` with a typed reason: `stopped`, `window_closed`,
  `budget_exhausted`, `billing_expired`, `host_busy`, `composition_unavailable`, `not_owner`.
  `host_busy` retries itself every `hostRetryMs` (2 min). For the others, fix the cause, then
  `POST /api/autopilot/release`: it puts the held task back in the queue and launches nothing by
  itself, so releasing while the cause still holds parks it again. It answers 409 when nothing is held.
- Acceptance evidence for an attempt: `GET /api/autopilot/attempts/<id>/acceptance`.
- Morning report: `node scripts/morning-report.mjs --token-file <file with a tasks.read credential>`
  (`--window <id>`, `--json`), or `GET /api/autopilot/report`. It lists outcomes, runtime, tokens
  and overshoot, charges, stop reason, unresolved remote effects, heartbeat gaps and attestation age.
  Read "Unresolved remote effects" first: every line there waits for you.

### Reading an acceptance run record

The run record is a row of the plane's `acceptance_runs` table, one per `runNo`. Read it with
`GET /api/autopilot/attempts/<id>/acceptance` (`tasks.read`). Never take the agent's own summary
as proof that acceptance passed.

- **Per run:** `sha` (the checkpoint that was tested), `sourceRef` and `sourceSha` (the trusted
  backlog the commands were read from), `snapshotPath` (the fresh read-only snapshot, never
  reused), `writable` (the declared writable set; everything else was read-only), `deadlineAt`
  with `deadlineBound` (`budget` or `window`), `state` and `reason`.
- **Per command (`commands`):** the command text, `replaySafe`, `status`, `exitCode` or
  `signal`, start and end times and an output tail. Every command runs through the offline
  wrapper (`setup/accept-as-agent`). The wrapper is not a field in the record, so check the host's
  `sudo` log for `accept-as-agent run` in the run's time span. A `passed` command has exit code 0.
  Any other exit code ends the run `failed` at that command.
- **Tree hash:** `treeBefore` and `treeAfter` must be equal. A difference, even a write that
  restored the bytes, makes the run `blocked`, and `treeDiff` lists the paths that changed.
  `unknownEffects` lists what a cut run may have done that the plane cannot know.

A run counts as a pass only when its `state` is `passed`, every command is `passed` with exit code
0, and the tree hash is unchanged. Check that the commands are the item's whole acceptance list
(for a gate item: install, typecheck, lint and test), not just one `grep`.

## 4. Stop

```sh
curl -s -X POST -H "Authorization: Bearer $CRED" -H 'content-type: application/json' -d '{"mode":"drain"}' localhost:<port>/api/autopilot/stop
curl -s -X POST -H "Authorization: Bearer $CRED" -H 'content-type: application/json' -d '{"mode":"now"}'   localhost:<port>/api/autopilot/stop
```

- `drain`: no new launch; the phase that is running finishes. Status shows `draining`.
- `now` (the default when no mode is given): also cancels a running session (its scope stops),
  finishes the attempt `cancelled`, and stops an acceptance run. Status `stopped`.
- Two things stop it without you: a GitHub 401/403 (`stopReason: github-auth`; put in a new token
  file, then start), and a restore (`stopReason: restored`).
- Independent of the plane, `aos-close.timer` stops every agent scope within a minute of a
  window's close, and each scope has its own `RuntimeMaxSec`. Both bound a dead plane, not a
  hostile agent (`setup/README.md`).

## 5. Heartbeat (D-14)

While the autopilot is not `stopped` (running or draining) the plane sends a bare GET to the URL
in `autopilot.heartbeat.urlFile` every `intervalMs` (default 10 min, minimum 1 min). Set up the
check (Healthchecks.io style, 10 minute period, grace of a few minutes, email to you), put its
URL in a file of the plane user with mode 0600, and set the key. An email means the box, the
plane or the network is down while it should be working. Stopping the autopilot writes a
`paused` row so stopped time is never counted as a gap. The report shows `silence` and `failed`
gaps, or "not tracked" if the key is missing.

### G17 outage drill

This drill proves the dead-man's switch end to end (plan §G, G17): stop the Plane for 20 minutes
inside a window and confirm that the alert arrives, then confirm the recovery. It passed on
2026-12-06. Only itay runs it, and only in a window approved for the drill. `<plane-unit>` is the
Plane's systemd user unit on the box.

1. **Verify a fresh ping.** In the check's dashboard, the last ping must be newer than one
   `intervalMs` (10 min) and the check must be up. On the box, `GET /api/autopilot/report` (or the
   morning report) must show recent pings with 0 failed. If the last ping is stale, fix that first:
   the drill would then measure the old silence, not the outage.
2. **Verify an idle approved window.** `GET /api/autopilot` must show `status: running` (the
   heartbeat only pings while not `stopped`), an open `window`, and no `attempt` in flight. If
   something is running, `drain` and wait for it to settle, or pick another window. Do not stop the
   autopilot for the drill: a stop writes a `paused` row and the drill would test nothing.
3. **Schedule the automatic restart first.** Before you stop anything, arm a one-shot timer that
   starts the Plane again 20 minutes later, so recovery does not depend on you or on your SSH
   session:

   ```sh
   systemd-run --user --on-active=20min --unit=aos-g17-restart systemctl --user start <plane-unit>
   systemctl --user list-timers aos-g17-restart.timer    # armed, about 20 min left
   ```

4. **Start the controlled 20-minute Plane outage.** Note the time, then
   `systemctl --user stop <plane-unit>`. Leave the network and the host up: the drill tests the
   Plane going silent, not the box.
5. **Confirm the DOWN email.** The monitor's deadline runs from the **last successful ping**, not
   from the moment you stopped the Plane: the alert is due at last ping + period + grace. With a
   10-minute period and a few minutes of grace, expect the DOWN email roughly 10 to 15 minutes
   after the last ping, which can be well before 20 minutes into the outage. In the 2026-12-06
   drill the Plane stopped at 11:18:55 UTC and the DOWN email arrived at 11:26:42 UTC, under 8
   minutes later, because the last ping was already a few minutes old. No email by last ping +
   period + grace is a FAIL.
6. **Verify the restarted API.** When the timer fires, check `systemctl --user status <plane-unit>`,
   then `GET /api/autopilot` on `localhost:<port>`: it must answer, and `status` must still be
   `running` (the state survives a restart). In the drill the timer started the Plane at
   11:39:03 UTC and the API listened at 11:39:13 UTC.
7. **Confirm the UP email.** The first ping after a restart is sent one `intervalMs` after the
   Plane starts, not at once, so the UP email comes about 10 minutes after the restart (11:49:10
   UTC in the drill). Then watch two more pings arrive at the 10-minute cadence. The report for
   the window shows the outage as a `silence` gap.
8. **Clean up.** `systemctl --user list-timers` must no longer list `aos-g17-restart`. Record the
   stop, DOWN email, restart, API-listening and UP email times in the Stage 4 backlog entry, not
   in this runbook. Never paste the check URL or its ping key anywhere: it is a secret.

If the restart timer did not fire, start the Plane by hand and record the drill as FAIL. If no
DOWN email arrives, the drill FAILs whatever happens next: check the check's period, grace and
email integration before trying again.

## 6. What waits for you

| You see | Meaning | You do |
|---|---|---|
| Attempt `publish_uncertain`, publication in `GET /api/autopilot/publications` | A push or PR create had no readable answer. It is never re-sent on its own. | Look on GitHub for a PR with `aos-publication: <id>`. Then `POST /api/autopilot/publications/<id>/resolve` with `{"action":"retry"}` or `{"action":"abandon"}` (abandon ends the attempt `cancelled`). |
| Attempt `blocked` (for example an approval expired) or `cancelled` | Final. Nothing retries it. | Fix the cause, then `POST /api/autopilot/attempts/<id>/requeue`. It stays final, becomes retryable, and still counts toward `attemptsPerItem` (2). Only `blocked` or `cancelled`, once. |
| Attempt `reserving` with `task admission blocked` in `dispatcher` (guarded composition only) | The workspace was closed while the reservation was made. No tick finishes it, also after the reopen. | `POST /api/autopilot/attempts/<id>/abandon`. It reads `os/<id>` on GitHub first, records and keeps a ref of ours, and ends the attempt `cancelled` (`external` for another lane's ref). If GitHub cannot be read it decides nothing. After the reopen, requeue it to retry the item. |
| Attempt `settled`, `accepting`, `suspended`, `accepted` or `publishing` with `task admission blocked` in `dispatcher`, or with reason `admission_blocked: …` (guarded composition only) | The workspace was closed after the session ended, so its acceptance or its publication did not start or stopped between two steps. A push or PR that was already out is still read back and recorded. Nothing takes it up again by itself, also after the reopen. | After the reopen, `POST /api/autopilot/attempts/<id>/continue`. Acceptance starts a new run and publication goes on from what is on GitHub, under your request. 409 means the attempt is not held, still has a run going, or waits for something else. `publish_uncertain` is still resolved as above; its `retry` is refused while the workspace is closed, `abandon` is not. |
| Item `blocked` because its `os/<id>` ref holds pushed work | The dispatcher will not reuse a ref that has more than the reservation commit. | Open a PR from it yourself, or delete the ref. |
| Publication `conflict` | A PR for the head exists without our marker, with another's, on another base or at another SHA. | It is not adopted. Decide by hand on GitHub. |
| `external_record` in the report | A restore found a reservation or marker PR it does not know. | Restore runbook, section 4. |
| `autopilot.parked` for `billing_expired` | The attestation is older than 30 days. | Re-attest (section 2), then release. |

## 7. Backup and restore

Before a window, take a backup (`pnpm --filter @agent-plane/api backup`). A nightly timer and an optional
off-host hook are provided (`setup/README.md`, "The nightly backup timer"); until itay installs
them nothing runs it on a schedule or copies it off the box. Restore, the report you must read
back and the start that follows are in `restore-runbook.md`.

## 8. Verify a deploy

Run `scripts/verify-deploy.sh` on the box after every deploy, and before a manual phone test. It is
read-only: it changes nothing, calls no provider and reads no credential file.

```
OP=<checkout> EXPECT_API=<version> bash scripts/verify-deploy.sh [EXPECTED_SHA]
```

It checks the checkout (HEAD, clean tree, the API version the code declares), the web build (newer
than HEAD, its build stamp, the `MARKERS` strings), the systemd unit (active, no restarts, started
after the build) and what the local listener serves (the same bundle and build stamp; waits up to
`WAIT`, default 90 s, because boot takes about 35 s). Section 5, the phone path, is advisory: a
direct loopback hit on the remote listener returns 403 by design. Settings are in the script header.

- **Build stamp.** Every `pnpm --filter @agent-plane/web build` writes `apps/web/dist/build.json`
  (the commit, whether the tree was dirty, the build time) and a `<meta name="agent-plane-build">`
  tag into `index.html`. The script fails when the stamp is from another commit or a dirty tree,
  and when the listener serves a page whose stamp differs from the build on disk. `STAMP=auto`
  (default) only warns when a build has no stamp, so a build made before the stamp existed still
  passes on its marker strings; `STAMP=require` fails it; `STAMP=off` skips the check.
- **`SECTIONS`** picks the sections to run (`SECTIONS="1 2 4"`; default `all`). Without section 3
  the script does not need `systemctl`. On the box, keep the default.
- **`MARKERS=""`** skips the marker strings. Once the box runs a stamped build, the stamp is the
  better marker: UI strings go stale with the next UI change.

| Exit | Meaning | You do |
|---|---|---|
| 0 | PASS (WARN lines are advisory) | Go on to the phone test. |
| 1 | FAIL | Do not start the phone test. Fix the FAIL lines or roll back. |
| 2 | BLOCKED | A tool or the checkout is missing, or a setting is invalid. Nothing was judged. |

Must stay a human step: the systemd and journal checks, the Tailscale Serve check and the phone test
itself, because they need the box, the plane user's session or the phone.

### 8a. Deploy readiness in CI (phase 0)

`.github/workflows/deploy-readiness.yml` is phase 0 of
[deploy-pipeline-design.md](deploy-pipeline-design.md). It runs on every push to `main`, on a pull
request that changes the readiness files, and by hand (Actions, "deploy-readiness", "Run workflow",
optionally with a full commit SHA). It has `contents: read` only, no secret, and never contacts the
box. A green run is evidence for the commit; it deploys nothing.

1. **Deploy class.** `scripts/deploy-classify.mjs` compares the commit with the newest `deploy/*`
   tag that is an ancestor of it, else with its parent, and prints the class in the job summary:
   `auto`, or the human classes with their paths (`migration`, `deps`, `host`, `contract-major`,
   `guard`; design section 6.3; a migration that only adds tables is `auto`, 12.4). A human class is an answer, not a failure: the job stays green.
   The tag only picks the base; it is never an approval.
2. **Scratch plane.** `scripts/deploy-readiness.sh` boots the commit's plane on `127.0.0.1:4186`
   under `env -i`, with a temporary home, the workspace `deploy-readiness` (no assistants, no GitHub
   token, empty database) and provider scopes off. It runs `verify-deploy.sh` with
   `SECTIONS="1 2 4" STAMP=require MARKERS=""`, then sends SIGTERM and requires exit 0 and no
   error-level line in the plane log. The temporary home is deleted afterwards.

Run the same check on a laptop or in a cloud container from a clean checkout:

```
pnpm install --frozen-lockfile
pnpm --filter @agent-plane/web build
bash scripts/deploy-readiness.sh            # PORT=4186 WAIT=120 KEEP_HOME=1 are optional
node scripts/deploy-classify.mjs            # --base <ref> --head <ref> --format text|json|markdown
```

`deploy-readiness.sh` exits 0 PASS, 1 FAIL, 2 BLOCKED (not installed, no web build, or the port is
taken). `deploy-classify.mjs` exits 0 for `auto`, 3 for a human class, 2 when git cannot answer.
Uncommitted changes make section 1 and the stamp fail, as they would on the box.

Phase 0 exit (design section 7): ten consecutive pushes to `main` with a green run, and a class
that matches what itay would have decided by hand. Phase 1 (an owner-run `aos-deploy` on the box)
needs its own go.

The script for the box is written: `setup/aos-deploy`, with the set-up steps in section 12.3 of the
design. It is not installed or enabled anywhere yet.

### 8b. Check the config before any restart

The plane refuses a config it cannot load, and it only says so at boot, with the unit already
stopped. Before every restart (a deploy, a config edit, a reboot you plan), run from the checkout the
plane will run:

```
pnpm config:check                 # ~/.agent-plane/personal/config.yaml, or AGENT_PLANE_HOME/AGENT_PLANE_WORKSPACE
pnpm config:check /path/to/<workspace>/config.yaml
```

It loads the file with the plane's own loader and every config check (a refused
`decisions.readOnlyPass.mode: applied`, an invalid value, the quota probe endpoint pin), and lists
every YAML error with its line, such as a duplicate key (two `decisions:` blocks). It opens no
database, takes no plane lock, writes nothing, starts nothing and makes no network call, so it is safe
while the plane runs. Values under secret-looking keys are printed as `[redacted]`.

| Exit | Meaning | You do |
|---|---|---|
| 0 | `config ok` | Restart. |
| 1 | `config REFUSED`, with the problems | Fix the file (the backup is where you left it); do not restart. |
| 2 | Usage error | Pass at most one path. |

It does not check what needs the live host: the account-enforcement check against this host's exit
evidence and the agent-user wrapper. A boot can still refuse for those; `verify-deploy.sh` (section 8)
shows them after the restart.

## Not built yet

Shipped and no longer listed here: the sudo narrowing (S2, applied 2026-12-09, see
[least-privilege-plan.md](least-privilege-plan.md)), the replacement-host drill (G18 PASS) and G15 live (PASS).
Still open, per the [Stage 4 proof matrix](stage4-proof-matrix.md), which holds the evidence:

- Nothing for the backup timer or the off-host copy on the reference host: both are installed and working (see `setup/README.md`). The destination stays itay's choice on any other host.
- G16 (a real night of three items) is OPEN; the TEST ONLY rows still need a host drive.
- G26 is the one PARTIAL row; G0 and G21 passed on the 2026-12-10 host probes (see the matrix).
- Codex as a fallback lane is P1-0 and is not part of this loop.
