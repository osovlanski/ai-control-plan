# First upgrade under exclusive control: `e96dd98` to `main`

**Status: done on the OCI box on 22 December 2026 (to `46fa308`). For the next upgrade use
[Later upgrades](#later-upgrades-from-a-plane-that-enforces-admission), which changes some of the steps
below. This document does not authorize a stop, a deploy or a restore.** Every step marked **OWNER**
needs itay's explicit go at that moment.

It answers the six requirements in [workspace-admission-review.md](workspace-admission-review.md),
"First upgrade requires exclusive control outside the Plane". It does not replace the admission work:
operator drain, reopen and held boot inside the Plane stay with slices C2b, C2c and D.

## What was checked in the repository

| Claim | Finding at `f443943` |
| --- | --- |
| The upgrade includes migration 069 | True. Since #573 and #575 it also includes 070 and 071. No lockfile, `package.json` or API version change. `setup/codex-profile` is the only host file. |
| 069 has no way back without a database restore | **Not so in practice.** There is no down migration, but 069 to 071 only add empty admission tables. The rollback build ran on the migrated database and kept the tasks written after the upgrade. A restore is the fallback for damaged data, because it loses everything written since the backup. |
| #565 can serve as the rollback | It passed a held boot and an ordinary boot on the migrated data at `35eac25`. Plain `e96dd98` cannot be qualified, because it has no held boot. |
| A running mission may be marked failed at boot | True (`Orchestrator.reconcileOnBoot`). The procedure refuses to stop while any run is unfinished. |
| Main is held after the upgrade | **No.** The entry point still builds the unguarded server. The hold is external and ends at release. |

If `main` has moved, qualify the exact new commit again (last section), because its migrations may differ.

## How exclusive control works

`setup/aos-hold` runs as root and puts two facts on disk. Both survive a crash of the tool and a
reboot, and neither depends on the old release cooperating.

1. **The Plane home is closed.** `~/.agent-plane` becomes `root:64117`, mode `0750`. No account is in
   group 64117, so no process of `ubuntu` or `aos-agent` can open the database, the config or the
   credentials by path. This covers callers nobody listed: cron, a shell, a second Plane, a backup
   job, an importer. Files below keep their owner. Release is one `chown` and one `chmod`.
2. **The unit cannot start.** A drop-in in `/etc/systemd/user/` carries an assertion that always
   fails, so a manual start, `Restart=` and boot are all refused.

A descriptor opened before the home closed would still work, so the tool then reads every process on
the host as root: open files, working directories, memory maps, provider and acceptance scopes, and
`aos-agent` processes. A process it cannot read counts as a blocker. This is what resolves the 205
processes that Round 3 could not see without root.

| Requirement in the review | Where it is met |
| --- | --- |
| 1. Inventory of callers and writers | `inspect`. Unlisted writers are excluded by the closed home, not by the list. |
| 2. Persistent hold, also after a reboot | Both facts above. No listener exists while held, so ingress has nothing to reach. |
| 3. No claim of an online freeze | `inspect` is advisory. A commit before the exit is found by comparison and blocks. |
| 4. Proof of absence, then a fresh comparison | `take`. Late commits, survivors and unfinished work block. It never cancels or restarts anything. |
| 5. Backup and integrity under custody, no gap before boot | `run` and `boot`, both inside the hold. See "Differences" for initialization. |
| 6. Replacement and rollback both boot held | `release` refuses unless both passed on the current data. |

### Differences from the review, for itay to accept

- **Admission stays uninitialized** in this first upgrade. The review asks for a closed, sealed admission state now. Today's
  entry point does not read it, so the database would say "closed" while the Plane takes work.
  An uninitialized state is already refused by the guarded server, never read as open. Slice D should
  initialize it in the same change that makes the entry point obey it.
- **No guaranteed quiet interval before the stop.** The old release can still launch work between
  `inspect` and its exit. That work is then found and blocks the upgrade, but it may be cut off.
  If that is not acceptable, this procedure is not available.
- **Accidents, not attacks.** A hostile process running as `ubuntu` could reach the workspace through
  a held command while one runs, because it has the same user ID. Root is also trusted.

## Before the day

1. Qualify the exact commits: `first-upgrade-rehearsal` is green for that `main` SHA and rollback SHA.
2. **OWNER** decides on #565: use its head as the rollback build. It is never merged into `main`.
3. As `ubuntu`, prepare two extra checkouts, so that builds do not add downtime:

   ```sh
   cd ~/workspace/personal
   PREV=e96dd98821c3a516ecafc76cc6ea001319c7dbca
   NEXT=<full main SHA>
   ROLLBACK=35eac25562cfe9f15617df8f7b10b864efde6cbb
   OP=~/workspace/personal/ai-control-plan-operator
   git -C $OP fetch origin main codex/rollback-plane-e96dd98-maintenance
   M=$(git -C $OP diff --name-only --diff-filter=A $PREV $NEXT -- apps/api/src/db/migrations | xargs -n1 basename | paste -sd,)
   echo "$M"   # the migrations step 4 may apply; read each one
   for p in "next $NEXT" "rollback $ROLLBACK"; do set -- $p
     git -C $OP worktree add --detach ~/workspace/personal/upgrade-$1 $2
     (cd ~/workspace/personal/upgrade-$1 && pnpm install --frozen-lockfile)
   done
   (cd upgrade-next && pnpm config:check) && (cd upgrade-rollback && pnpm config:check)
   ```

4. **OWNER**, with the sudo password, installs the reviewed tool as a root-owned file. Compare the
   hash with the one in the pull request first, because `ubuntu` can write the checkout:

   ```sh
   sha256sum upgrade-next/setup/aos-hold
   sudo install -o root -g root -m 0755 upgrade-next/setup/aos-hold /usr/local/lib/aos/aos-hold
   sha256sum /usr/local/lib/aos/aos-hold upgrade-next/setup/codex-profile /usr/local/lib/aos/codex-profile
   ```

5. Look for blockers while the Plane runs. This changes nothing but its own lock file:

   ```sh
   sudo /usr/local/lib/aos/aos-hold inspect
   ```

   - Finish, cancel or disable each blocker through the running Plane. Do not use stop-now.
   - Compare each `REVIEW` task with what you expect. They stay exactly as they are.
   - An old approval, input, wait, verification or restore record has no process behind it. After
     reviewing it, except it by exact ID: `--except approval:<id>`. This grants nothing and approves
     nothing. Pass the same options to `take`.

## The day

Pick a time with no Autopilot window for two hours, away from the nightly backup (03:30 to 04:15 box
time). The heartbeat stops during the outage, so the external dead-man's switch may alert. Keep
Cockpit running: a held boot needs its registry when that is enabled.

| # | Who | Command (as root unless noted) | Must end with |
| --- | --- | --- | --- |
| 1 | ubuntu | `systemctl --user start aos-backup.service`, then read its journal | `integrity: ok` and `off-host copy done` |
| 2 | **OWNER** | `aos-hold take --authorize-stop` | `held` |
| 3 | root | `aos-hold run -- node --import tsx src/bin/autopilot-backup.ts` | a second backup, taken under the hold |
| 4 | root | `aos-hold boot --checkout ~ubuntu/workspace/personal/upgrade-next --sha $NEXT --expect-migrations $M` | `boots held on this data` |
| 5 | root | `aos-hold boot --checkout ~ubuntu/workspace/personal/upgrade-rollback --sha $ROLLBACK` | `boots held on this data` |
| 6 | ubuntu | `git -C $OP checkout --detach $NEXT`, then in `$OP`: `pnpm install --frozen-lockfile` and `pnpm --filter @agent-plane/web build` | a clean checkout at `$NEXT` |
| 7 | **OWNER** | `aos-hold release --to $NEXT --rollback $ROLLBACK --authorize-release` | `released. Nothing was started` |
| 8 | **OWNER** | as ubuntu: `systemctl --user start agent-plane-operator.service` | the ordinary service |
| 9 | ubuntu | `OP=$OP bash $OP/scripts/verify-deploy.sh $NEXT` and the task list | no failure, and the same unstarted tasks |

Steps 7 and 8 are separate on purpose. Release is the moment ordinary writers can come back, and
client retries reach the Plane as soon as it starts. Autopilot, unstarted tasks and live Codex
acceptance each need their own go afterwards. A held boot checks no credential and calls no provider.

`release` leaves its record in `/var/lib/aos-hold/record-<operation>.json`, readable by root only. It
holds IDs and digests, never row contents.

## Later upgrades, from a plane that enforces admission

Since 23 December 2026 the plane on the box enforces workspace admission. The day stays as above, with
these differences. The hold tool must be the version that knows admission: reinstall it first (step 4 of
"Before the day"). An older copy refuses the first held boot after a restore, and passes the second.

| When | What changes |
| --- | --- |
| Before the day | `inspect` refuses a checkout with local changes. If the switch is still a local edit in `$OP`, commit it there: `git -C $OP commit -am "guarded entry"`. Do not stash or revert it, because a restart would then come up unguarded. |
| `$PREV` and `$ROLLBACK` | `PREV=$(git -C $OP rev-parse HEAD)`, and `ROLLBACK=$PREV`: the running release has a held boot and enforces admission. #565 is no longer the rollback. It ignores a closed workspace and takes new work. |
| Before step 2, **OWNER** | `workspace close --minutes 30 --reason upgrade` must end `closed`. New work is refused while sessions finish, so nothing can start between `inspect` and the stop. |
| Rehearsal | Give the workflow `next=$NEXT` and `running=$PREV`. Without `running` it upgrades between two copies of `$NEXT`, so it applies no migration and never boots your real rollback. |
| Steps 4 and 5 | They also end with `the workspace is closed until you reopen it`. |
| After step 9, **OWNER** | `workspace status`, then `workspace reopen --seen <position> --reason upgrade-done`. Until then the new release refuses new work, on purpose. |

The `workspace` commands are in [runbook.md](runbook.md), "Close and reopen the workspace". They talk to
the running plane, so they do not work under the hold.

**Abort or rollback:** the workspace is still closed afterwards. Reopen it the same way.

**After a restore** the first held boot of a build that enforces admission moves the workspace to a new
position, and the tool accepts exactly that one step. An open workspace comes back `closing`: after the
start run `workspace wait`, then reopen. If the backup is older than the set-up (23 December 2026),
the tool says `admission was never set up in this data`. The plane then serves diagnostics only: stop it, run
`workspace initialize --reason restored`, start it, and reopen.

## When something says BLOCKED

The Plane is down and stays down. Nothing expires and nothing reopens by itself.

| Situation | Do |
| --- | --- |
| `take` names a process | Find out what it is and stop it with its owner's consent. Run `take` again. |
| `take` names a late change or unfinished work | It stays blocked even after the writer is gone. Keep the output, then abort. |
| `take` or `release` was interrupted, or the host rebooted | Run the same command again. |
| Before step 4 you want the old release back | **OWNER**: `aos-hold abort --authorize-release`, then start the unit. Refused once the data changed. |
| Abort reports interrupted work | The old release may mark it failed at boot. **OWNER** adds `--accept-interrupted`. |
| Step 4 or 5 fails after the migration | Read the log it names. If no work changed and the rollback build passes, release that one (it may be its own `--rollback`). If work changed, restore. |
| Step 4 or 5 is refused only for `exited N on SIGTERM` | The build came up held but did not exit 0 when stopped. The tool starts it with `node --import tsx`, so no launcher sits between them and the exit code is the Plane's own. Read the log it names. Treat it as a failed boot, do not repeat until it passes, and handle it like the row above. A copy of `aos-hold` installed before this was fixed starts the tsx launcher instead, which can exit 143 on a busy single CPU for a healthy build: there, one repeat that passes is enough. |
| A held command left a process, or the tool was killed during `boot` | Stop that process. If the data differs from the last check, restore. |

**Rollback after release.** Repeat steps 2, 3 and 5, put `$OP` at `$ROLLBACK`, build, then
`release --to $ROLLBACK --rollback $ROLLBACK --authorize-release`. This keeps the work written since.
`take` also accepts a Plane that is already down or failing.

**Restore, only for damaged data. OWNER.** Under the hold:

```sh
aos-hold run --replaces-db -- node --import tsx src/bin/autopilot-backup.ts restore --from latest
```

`latest` is the newest backup, so name the file when that is not the one you want. An interrupted
restore can be neither booted nor released: run it again. The next held boot records the restore and
stops Autopilot. Autopilot then needs the report read back ([restore-runbook.md](restore-runbook.md)),
and until that restore is cleared a later `take` needs `--except restore:<id>`.

## Evidence

`scripts/rehearse-first-upgrade.sh` runs the real `e96dd98`, candidate and rollback builds as a systemd
user service with `Restart=on-failure`, and the real `setup/aos-hold`. It covers:

- refusal without authority, with unfinished work, and with another process on the database;
- a writer that opens the database after the inspection, commits before the close and keeps its
  connection: found, named, and still blocking after it is gone;
- `kill -9` of the tool while it takes the hold;
- a unit start, a Plane started by hand, a backup job and a plain read, all refused under the hold;
- a restart with the enabled unit: it stays down;
- a build that crashes, one that does not exit 0 on SIGTERM, and one that writes work and connects out
  while held: all refused;
- upgrade, rollback without a restore, and a restore killed halfway;
- a later upgrade from a release that enforces admission: closed before, closed after, and reopened by the
  owner; a restore on such a release; and a build that reopens the workspace by itself, which is refused
  and stays refused on a second try.

The first restart was a hard kill of the whole systemd host followed by a fresh boot of the same disk,
in a container. The workflow `.github/workflows/first-upgrade-rehearsal.yml` repeats everything on a
throwaway VM, where it restarts the user's service manager instead of the machine.

**Not covered.** The box itself, its real database, Cockpit registry sync during a held boot, the
`aos-agent` user manager and sudo rules, live providers, remote sign-in and Autopilot. `inspect` on the
box is the first real check of the host, and it is safe while the Plane runs. The outbound check in a
held boot samples once a second, so a very short connection can escape it.

**Qualify a newer commit:** Actions, `first-upgrade-rehearsal`, "Run workflow", with the full SHAs.
For an upgrade from a plane that enforces admission, put the SHA of the release on the box in `running` and
leave `rollback` empty. The last stage then upgrades from exactly that release to exactly `next`, and back.
