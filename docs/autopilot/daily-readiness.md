# Daily readiness checklist and maintenance sequence

For the operator of the OCI reference host. It reuses what is already installed (the plane unit, `aos-backup`, the evidence job, the heartbeat). It adds no service and no timer. Every command in section 1 is read-only: it never restarts anything, never opens a window and never reads or prints a secret.

Layout, as observed on 2026-12-09: user unit `agent-plane-operator.service`, run from the `ai-control-plan-operator` checkout, database `~/.agent-plane/personal/agent-plane.db`, local backups in `~/.agent-plane/personal/backups/`, deploy records in `~/.agent-plane/personal/deployments/`. Adjust the paths if the host differs. Backup and restore details are in `restore-runbook.md`; the autopilot runbook is `runbook.md`.

## 1. Five-minute daily check

Run these from any shell on the host. `DB` opens the database read-only (`mode=ro`), which is safe while the plane runs.

```sh
DB=~/.agent-plane/personal/agent-plane.db
Q() { sqlite3 "file:$DB?mode=ro" "$1"; }
```

| # | Check | Command | Healthy | If not |
|---|---|---|---|---|
| 1 | Deployed SHA against main | `git -C ~/workspace/personal/ai-control-plan-operator rev-parse --short HEAD; git ls-remote https://github.com/osovlanski/ai-control-plan refs/heads/main \| cut -c1-7` | Equal, or the difference touches only code the plane does not run (compare with `git diff --stat <live> origin/main -- apps/api/src apps/api/src/db/migrations setup`) | Plan a deploy (section 2). Do not deploy during a window. |
| 2 | Unit state | `systemctl --user show agent-plane-operator.service -p ActiveState -p NRestarts -p ActiveEnterTimestamp` | `active`, and `NRestarts` and the start time match your last deploy | An unexpected restart: read `journalctl --user -u agent-plane-operator.service --since yesterday -o cat` before anything else. |
| 3 | Heartbeat age | `Q "select cast((strftime('%s','now')-strftime('%s',substr(at,1,19)))/60 as int)\|\|' min, ok='\|\|ok from autopilot_heartbeats order by rowid desc limit 1;"` | Under 20 minutes and `ok=1` (the cadence is 10) | Check the unit, then the external dead-man's-switch dashboard. |
| 4 | Last backup | `journalctl --user -u aos-backup.service -n 40 -o cat --no-pager \| grep -E 'takenAt\|integrity\|lastMigration\|off-host copy\|Failed'` | `"integrity": "ok"`, `takenAt` within 26 hours, `lastMigration` equal to the newest file in `apps/api/src/db/migrations`, and `off-host copy done` | Run section 2 step 1 by hand. |
| 5 | Evidence job | `cat ~/.local/state/aos-backup-evidence/latest.txt` | Reports a successful scheduled invocation and a fresh object found by `HeadObject` | See the note on stale wording below. |
| 6 | Timers | `systemctl --user list-timers aos-backup.timer aos-backup-evidence.timer --no-pager` | Both have a `NEXT` within 24 hours | `systemctl --user enable --now <timer>` is a host change: ask the owner. |
| 7 | Non-final attempts | `Q "select id,item_id,state from autopilot_attempts where final_at is null;"` | None, unless a window is open and a run is expected | A stuck attempt needs the operator, see `runbook.md`. |
| 8 | Open window | `Q "select id,opens_at,closes_at,max_items from autopilot_windows order by created_at desc limit 1;"` and `Q "select status,stop_reason from autopilot_state;"` | A window is open only when you opened it. The state is what you expect. | Never leave a window you did not open. |
| 9 | Queued items | `node scripts/backlog-check.mjs` from a checkout of main | `oci-loop` and night-eligible counts match what you plan to run tonight | Zero means the autopilot has nothing to do. |
| 10 | Pending approvals | `Q "select id,created_at from approvals where state='pending' order by created_at;"` | None created in the last day. Older rows are stale (see below) | Answer or let expire. |

**Stale rows seen on 2026-12-09.** Two approvals created on 2026-09-25 are still `pending`. They are old interactive sessions, not autopilot work. Judge check 10 by age, not by count.

**Stale wording in the evidence job.** `latest.txt` ends with a fixed line saying `D-14/G17: OPEN` although G17 passed on 2026-12-06 (`stage4-proof-matrix.md`). The line lives in the operator-owned `~/.config/aos/backup-evidence.py`. This is a proposal, not an edit: change that one string to `D-14/G17: PASS 2026-12-06 (see stage4-proof-matrix.md)` or remove it, so the report stops contradicting the matrix.

**Backups that did not run.** On 2026-12-09 the newest backup was the one taken at 08:21Z before a deploy, not a later one. The nightly timer fires at 03:49Z. A deploy, a restore drill or a G15-style window does not take a backup by itself: take one by hand before and after a change you would hate to lose (step 1 below).

## 2. Maintenance sequence

Use this for a deploy or any change to the plane. Only the owner runs it, and never while a window is open.

1. **Back up.** `systemctl --user start aos-backup.service`. Wait for it to finish, then read the journal as in check 4. It writes the local copy, checks integrity and runs the off-host hook.
2. **Preflight.** Check 7 and 8 above show no non-final attempt and no open window. The checkout is clean: `git -C <operator checkout> status --porcelain` prints nothing.
3. **Deploy.** Fetch, detach the operator checkout to the new `origin/main`, install with the pinned pnpm, build the web app, restart the unit. Migrations apply on boot and are forward-only. Write a record in `~/.agent-plane/personal/deployments/oci-operator-<stamp>/` (the previous ones are the template: README with the verdict, the preflight output, the backup copy and its sha256, the running SHA).
4. **Verify.** Anonymous request returns 401, an authenticated request returns 200, `schema_migrations` shows the expected count, the journal has no errors since the start, `NRestarts` is 0, and a heartbeat with `ok=1` lands within 10 minutes.
5. **Rollback.** Check out the previous SHA in the operator checkout and restore the database copy from step 1 (`restore-runbook.md`, section 2). If a migration was applied, the database cannot go back without that copy: the older code will not run on a newer schema.

## 3. Restore compatibility with the current migrations

Verified on 2026-12-09 with a scratch plane, never the live database.

- **Source.** The newest local backup, `agent-plane-20261209T082153Z.db` (migration 063, sha256 matched its manifest).
- **Restore.** Copied into a new temporary directory and restored with `backup -- restore --from latest`, with `AGENT_PLANE_HOME` and `AGENT_PLANE_WORKSPACE` pointing into that directory. The marker `restored_at.json` was written and the database placed. Nothing outside the temporary directory was touched.
- **Boot.** The plane at current main booted on a spare loopback port (4186) with an empty environment, its own home directory and no GitHub credential. It applied migration 064 on boot and finished with 64 migrations.
- **Restore gate.** `GET /api/autopilot` returned `stopped` with `stopReason: restored`. `GET /api/autopilot/restore` returned `pending: true`, `reportComplete: true`, no problems, and `startBlockedBy.setting: restore.report`: the start waits for the report to be read with `autopilot.operate`. A reconcile and a report read both returned 200.
- **Shutdown.** SIGTERM, exit code 0, no error lines in the server log.
- **Clean up.** The temporary directory was deleted. The live plane was untouched: still `1f675a4`, `NRestarts=0`, heartbeat `ok=1`, `autopilot_state` still `running`.

**Not shown.** The final `POST /api/autopilot/start` after the report read was not reached. A start is refused first on settings the live plane has (`execution.harnessModes.single`, then `composer.requireRevision`), and `composer.requireRevision` needs a Cockpit bundle the scratch plane does not have. The order of the restore gate against a successful start stays covered by `apps/api/test/autopilot-restore.test.ts` only. The restore reconciled against an empty GitHub view (no credential), so this run says nothing about the nine-ref and marker-match results of the G18 drill. A restore of a 064 backup was drilled on 2026-12-10 (below).

**064 backup, drilled 2026-12-10 (owner-run on the box, output pasted in the project thread; no Claude host access).**

- **Source.** `agent-plane-20261210T035030Z.db` (migration 064, integrity `ok`, sha256 matched its manifest `ad77839a…`), the scheduled 03:50Z backup.
- **Restore and boot.** Copied with its manifest into a `0700` temporary directory and restored with `backup -- restore --from latest` (`AGENT_PLANE_HOME` and `AGENT_PLANE_WORKSPACE` pointing into it); the marker `restored_at.json` was written. Current main booted on port 4186 under `env -i` with no GitHub token and a throwaway `FAKE-drill-operate-not-real` operator secret (only its hash was stored). `schema_migrations` held 64 rows and the log held 0 lines matching `error|fatal`.
- **Gate.** Anonymous request 401. `GET /api/autopilot`: `stopped`, `stopReason: restored`. `GET /api/autopilot/restore`: `pending: true`, `reportComplete: true`, `startBlockedBy.setting: restore.report`. Reconcile and the report read (`autopilot.operate`) both succeeded; the report had `complete: true` and no problems; afterwards the restore showed `reportReadCurrent: true` with no `startBlockedBy`.
- **Shutdown and clean-up.** SIGTERM, exit 0. The temporary directory (it held a copy of the live database) was deleted. The live plane was untouched: `MainPID 174493`, `NRestarts=0`.
- **Not shown.** `POST /api/autopilot/start` after the report read (the scratch plane has none of the live settings it refuses on first). The report's publication rows said "GitHub not read for this repo", so the nine-ref and marker-match results of the G18 drill are not repeated here. The copied database carried a billing attestation that expires **2026-12-14 08:51Z**; a window needs a current attestation.

## 4. What this file is not

It does not replace `restore-runbook.md`, add a backup or monitoring service, or change any timer. It does not authorize a deploy, a window or a restore on the live plane: those stay owner steps.
