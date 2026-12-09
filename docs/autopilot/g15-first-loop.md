# G15 first loop: evidence for PR #380

Plan row (`docs/agentic-os-auto-copilot-plan.md` §G): *Real Claude: one item end to end on the real repo. Pass: one draft PR with the marker and verdict, no human step.* The backlog restates the bar after the first attempt (#270) was disqualified: *a fresh run in an approved window, from window open through draft PR publication, with no operator intervention* (`docs/progress/backlog.yaml`, item `g15-first-loop-live`).

Collected 2026-12-08 on the OCI reference host, read-only, with the owner present. Nothing was restarted, stopped, reconfigured or written. The plane database was opened only as `file:<db>?mode=ro` and never with `.backup`. No hostnames, ports, tokens or transcripts are recorded here.

## Verdict

**G15: PASS for the loop. The acceptance behind it was a four-phrase `grep`, so this is not evidence that an agent can pass install, typecheck, lint and test unattended.**

- Item `document-heartbeat-recovery-drill`, attempt 1, ran from window open to published draft PR #380 without a single non-read call to the plane, without an approval, without a requeue or release, and without a plane or unit restart. The first and only launch started 6 minutes after the window opened because the provider quota had been exhausted, and went to a draft PR in 7 minutes 3 seconds from window open.
- #380's acceptance was one command: `grep -Fq` for four phrases in `docs/autopilot/runbook.md`. It ran for 131 ms. It proves select, reserve, launch, accept, push and PR create under the autopilot with no human step. It does not prove the agent can pass the repository's own gates unattended, and the matrix (`stage4-proof-matrix.md`) does not claim that. The attempt-17 run (#270) did pass install, typecheck, lint and test in acceptance, but that run is disqualified for G15 because an operator window and release happened during it.
- The plan's wording ("one task goes to its tests and then to a draft PR") is met literally by the item's own acceptance. If itay wants G15 to mean "full gate under the autopilot", queue one more night-eligible item whose acceptance runs the repo gates, and treat this verdict as the loop-shape pass only.
- Not verified from the host: the Healthchecks receipt for the heartbeat pings, and the contents of `osovlanski/aos-oci-ops` (not read in this pass).

## Attempt under test

| Field | Value |
|---|---|
| Item | `document-heartbeat-recovery-drill`, lane `oci-loop`, attempt 1 |
| Attempt id | `apa_c83fad1e-d7eb-435e-8d41-52dc48b6e70f` |
| Reservation | `544c9529-557e-4c59-81da-7d0552116c77` at `11ed19d9565f443678b113c037ac88decf6ea855` (outcome `created`, base `cc34824a609b7eba9aa23d2deac3caa1ef547ed2`) |
| Task / session | `AG-mxbv3cg81` / `es_4b725f97-0566-44ff-9643-bc7786a4fc8b` |
| Publication | `pub_73abe7fd-23de-482e-9d52-944e51bc7bb3`, verified SHA `855c90765c05e1bc1b5b05b28af21305fb735fbf`, state `published`, PR #380 |
| PR | created 2026-12-08T04:02:02Z as a draft; marked ready for review by the owner at 06:34:35Z; merged by the owner at 06:35:16Z (merge `42f8964`); no reviews, no comments |

## Window

| | |
|---|---|
| Window id | `apw_63bff3cf-a0a3-4db6-8a87-cbad0d84f3a0` |
| Opened (clock) | 2026-12-08T03:55:00Z |
| Closes | 2026-12-08T04:45:00Z, max 1 item |
| Created by | operator credential `op_a6ebfd49` through `POST /api/autopilot/windows` at 2026-12-07T07:41:10Z, about 20 hours before it opened |
| Charged | once, at 04:01:03.052Z (`autopilot_window_charges`), the moment the session was admitted |

The window opened by the clock. The credential id names the operator secret, not a person; the plane records no human identity beyond it. The same credential created every window since 2026-12-05 and started the autopilot at 2026-12-06T11:07:58Z.

The reservation was made earlier, in a different window (`apw_c65f5bb2`, 2026-12-06T13:12:51Z to 13:57:51Z, also created by `op_a6ebfd49`). The first dispatch in that window was re-parked at 13:13:13Z with reason `no_candidate`: the Claude seven-day quota bucket was exhausted (observed 12:59:13Z) and the second assistant has no auth. The scheduler set `not_before = 2026-12-08T04:00:00.428Z` and woke the task by timer at the next minute tick, 04:01:00Z. That window was never charged. So the 6-minute gap between window open and launch is the provider reset, not a human or a gate.

## State transitions with timestamps (UTC)

Only the current state of an attempt is stored (`autopilot_attempts.state` and `updated_at`). The rows marked *inferred* are the attempt state implied by the timestamp of the table that records the step; the others are directly recorded.

| Time | Event | Source |
|---|---|---|
| 12-06 13:12:51 | `POST /api/autopilot/windows` (window 1) | plane request log, `autopilot_windows` |
| 12-06 13:12:55.668 | attempt `reserving` (reservation commit `11ed19d` on `os/document-heartbeat-recovery-drill`) | `autopilot_attempts.created_at`, dispatcher log |
| 12-06 13:12:59.336 | attempt `admitted`, task `AG-mxbv3cg81` created, resource wait attached | dispatcher log, `tasks.created_at`, `scheduler_events` 1085 |
| 12-06 13:13:13.164 | dispatch reserved by timer | `scheduler_events` 1086 |
| 12-06 13:13:13.443 | dispatch re-parked `no_candidate`; wait gen 2 until 12-08 04:00:00.428; attempt stays `admitted` | `scheduler_events` 1087-1088, `wait_conditions` |
| 12-06 13:57:51 | window 1 closes, never charged | `autopilot_windows`, `autopilot_window_charges` |
| 12-07 07:41:10 | `POST /api/autopilot/windows` (window 2, opens 12-08 03:55) | request log, `autopilot_windows` |
| 12-08 03:55:00 | window 2 opens | clock |
| 12-08 04:01:00.152 | dispatch reserved by timer, resource `oci-heavy` claimed at 04:01:00.230 | `scheduler_events` 1089-1090 |
| 12-08 04:01:03.018 | session `es_4b725f97` started; charge row and `autopilot_sessions` row at 04:01:03.052 (deadline 04:43:00, bound `window`); attempt `running` (*inferred*) | `scheduler_events` 1092, `autopilot_sessions` |
| 12-08 04:01:03.064 | scope `aos-run-att_6b920765-...` entered | `scheduler_events` 1093, sudo log |
| 12-08 04:01:49.031 | run ended; 8 tool calls, 1 file change; checkpoint commit `855c907` | `events`, PR commit list |
| 12-08 04:01:49.488 | resource released; attempt settled (`cgroup_empty`); attempt `settled` (*inferred*) | `scheduler_events` 1094-1095 |
| 12-08 04:01:49.915 | task `COMPLETED` | `tasks.updated_at` |
| 12-08 04:01:49.924 | acceptance run `acr_12e8507b` run 1 started, deadline 04:43:00; attempt `accepting` (*inferred*) | `acceptance_runs` |
| 12-08 04:01:56.502-56.633 | the one acceptance command: exit 0 | `acceptance_runs.commands_json` |
| 12-08 04:01:57.501 | acceptance `passed`, tree hash before = after; attempt `accepted` | `acceptance_runs`, dispatcher log |
| 12-08 04:01:57.536 | publication created; attempt `publishing` (*inferred*) | `autopilot_publications.created_at` |
| 12-08 04:01:58.292 / 04:02:01.129 | push issued / settled ok (lease value = reservation SHA) | `autopilot_publication_mutations` 3 |
| 12-08 04:02:01.713 / 04:02:02.981 | PR create issued / settled ok, PR #380 | mutations 4 |
| 12-08 04:02:02.982 | attempt `published`, final | `autopilot_attempts.final_at` |

Window open to PR create: 7 min 3 s. Session start to PR create: about 1 minute. Session runtime 47.2 s, acceptance 7.5 s, both recorded in `autopilot_runtime`. Autopilot state row: `running`, `updated_at` 2026-12-06T11:07:58Z, unchanged throughout.

## Operator calls in the interval

Method: the plane's request log (method and URL only, no bodies and no caller identity) for the whole span from the plane's last start (2026-12-06T11:39:13Z) to 2026-12-08T04:10Z, plus the tables an operator action would touch.

- Non-GET requests in that whole span: **two**, both `POST /api/autopilot/windows` (12-06T13:12:51Z and 12-07T07:41:10Z). Both predate window open. Between window open (03:55:00) and PR create (04:02:03) there were 49 requests, all `GET` (the dashboard poll of `/api/autopilot`, `/report`, `/publications`, `/scope`, the attempt's acceptance, asset usage and memory proposals).
- No `start`, `stop`, `release`, `dispatch`, `resolve`, `requeue`, externals, task cancel or approval request in the span. `autopilot_attempts.requeued_at` and `requeued_by` are empty for this attempt. `autopilot_externals` is empty. `autopilot_publication_duplicates` is empty.
- Approvals: no row for the session in `approvals`; no `session_inputs` row for it.
- Reads before the window, all `GET`: the task, its wait, routing and estimate on 12-06 at 15:27 and 15:31-15:32, and the task and its wait on 12-07 at 07:40:39, 31 seconds before the window-2 `POST`.
- Host: no SSH login accepted between 12-08 00:00 and 04:03. The only `sudo` calls from 03:55 to 04:03 are the plane's own `run-as-agent run`, `run-as-agent stop` and `accept-as-agent run` wrappers.
- Config and credentials: mtimes of `config.yaml`, the operator-secret hash file and the GitHub token file are all 2026-12-05 (the G18 rotation), before the reservation. The plane unit file and its three drop-ins were last changed 2026-12-03 or earlier.

Limit of this evidence: the request log cannot identify a caller, and a direct write to the database would not appear in it. Nothing contradicts a clean run: every row timestamp above is consistent with the plane's own writers, and the plane's `updated_at` values show no out-of-sequence edit.

## Restarts between window open and PR creation

None, at any level.

- Plane unit: one `Server listening` line in the whole span (2026-12-06T11:39:13Z, from the G17 recovery). Main PID unchanged, `NRestarts=0`. The plane's incarnation row begins at 04:01:02.586Z with the plane's pid; it is created with the first harness session, so it is not a restart marker.
- Heartbeat: eight consecutive pings, 10 minutes apart (03:39:10 to 04:49:10), all HTTP 200, zero failures, no `paused` row.
- Host: one boot since 2026-08-29; no reboot in the span. Backup ran at 03:49:44Z to 03:49:48Z (exit 0, integrity ok, off-host hook ran), five minutes before window open; the backup-evidence job ran at 04:30:00Z, after the PR.

## Deployed revisions versus main

Main at collection: `b08a036` (#382), API 2.35.

| Unit | What runs | Revision | Versus main |
|---|---|---|---|
| Plane (`agent-plane-operator.service`) | the `ai-control-plan-operator` checkout, started 2026-12-06T11:39:13Z; the checkout last moved 2026-12-01T19:54:44Z, so the running code is its HEAD | `71244f4` (#308 merge), API 2.28, working tree clean | 196 commits behind. The dispatcher, publications, acceptance runner and heartbeat sources have no diff against main. `modules/autopilot.ts` differs by 37 lines (the qcq-04b launch-check and deadline commit, and "a failed attempt stores why its task failed") |
| Backup (`aos-backup.service`) | `setup/aos-backup` from the main checkout named in the operator-owned `backup.env` | main checkout at `91eb2ea` (since 2026-12-06T13:18:47Z) | the script's blob equals main's (`602c136`), last changed by `5e7202b` (#351). The off-host hook and the local script are operator-owned files outside the repo and were not read |
| Heartbeat | in-process module of the plane, not a separate unit | `71244f4`, as the plane | no diff against main in `autopilot-heartbeat` |
| Host files in `/usr/local/lib/aos` | installed by `aos-setup` | `accept-as-agent`, `run-as-agent`, `aos-close`, `aos-agent-net.*`, `aos-setup`, `aos-status`, `rollback.sh` are byte-identical to main's `setup/` | current |

This also settles the backlog note that "the exact deployed revision of #351 remains unverified": the backup checkout was fast-forwarded to the #351 merge `26df63d` at 2026-12-05T12:50:48Z and moved on to descendants (`12b639d`, then `91eb2ea`), all of which contain `5e7202b`. The 2026-12-06T03:50:31Z backup run therefore executed the #351 script.

## Findings

1. **G15 acceptance was a grep.** Say so when signing off (see Verdict). The loop shape is proven; the unattended repo gate under the autopilot was last shown by attempt 17 (#270), which is disqualified for G15.
2. **The plane is 196 commits behind main.** The pieces G15 uses are unchanged, but anything merged since 2026-12-01 is not under the live autopilot. A redeploy before the next window is a separate, owner-approved step.
3. **The earlier note that G15 closed on #270 was wrong.** The backlog (#356) is right: a window and an operator release happened during that run.
4. **The quota gate did the pacing.** A seven-day bucket parked the task for 39 hours and woke it on its own. That is a live instance of the G7 path (see the matrix).
5. **A request log with no caller identity is a thin audit trail** for "no operator intervention". It is enough here because the span contains no mutating call at all, but a future proof would be stronger if the plane logged the credential id on every mutating route.

## Reproduce (read-only)

```
sqlite3 'file:<plane home>/agent-plane.db?mode=ro' \
  "select id,state,reason,created_at,updated_at,final_at,requeued_at from autopilot_attempts where id='apa_c83fad1e-d7eb-435e-8d41-52dc48b6e70f';
   select * from autopilot_windows order by opens_at desc limit 2;
   select * from autopilot_window_charges; select * from autopilot_sessions;
   select * from autopilot_publication_mutations where publication_id='pub_73abe7fd-23de-482e-9d52-944e51bc7bb3';
   select id,type,at from scheduler_events where task_id='AG-mxbv3cg81' order by id;
   select count(*) from approvals where session_id='es_4b725f97-0566-44ff-9643-bc7786a4fc8b';"
journalctl --user -u agent-plane-operator.service --since "2026-12-06 11:30" --until "2026-12-08 04:10" -o cat \
  | jq -R -c 'fromjson? | select(.req.method != null and .req.method != "GET") | {t:(.time/1000|todate), m:.req.method, u:.req.url}'
systemctl --user show agent-plane-operator.service -p ExecMainStartTimestamp,NRestarts
git -C <operator checkout> rev-parse HEAD; git -C <backup checkout> rev-parse HEAD
```

# G15 second run: full-gate acceptance (PR #404)

Collected 2026-12-09 on the OCI reference host, read-only, while the owner watched. The plane database was opened only as `file:<db>?mode=ro`. No hostnames, ports, tokens or transcripts are recorded here. This run closes the caveat in the first run's verdict: its acceptance was a four-phrase `grep`.

## Verdict

**PASS.** Item `g15-second-run-full-gates`, attempt 3, went from reservation to draft PR #404 inside the second approved window. Its acceptance ran the repository's own gates in the offline snapshot: `pnpm install --offline --frozen-lockfile`, `pnpm typecheck`, `pnpm lint` and `pnpm test` all exited 0, then the `grep` for the new runbook subsection passed. The tree hash before and after acceptance is equal.

- After the window opened, the plane received no write request. The only non-GET request from 08:50Z to the end of the run was the window-open `POST /api/autopilot/windows` at 08:59:25Z, before the window opened at 09:02:25Z. There was no release, requeue, resolve, dispatch, start, stop, second window, approval or session input.
- Two limits on that claim. The request log has no caller identity (see the first run's Findings, point 5). And attempts 1 and 2 of this item failed earlier the same day, in a different window, for an infrastructure reason (below); they are not part of this run, and the requeue count of attempt 3 is empty.
- #404 was published as a draft and merged by the owner on 2026-12-09 (merge `61ae64d`). The merge is the owner's decision after the run and is not part of the G15 evidence.

## Attempt under test

| Field | Value |
|---|---|
| Item | `g15-second-run-full-gates`, lane `oci-loop`, attempt 3 |
| Attempt id | `apa_5fece407-92b5-4d73-a714-49abe3a7e999` |
| Reservation | `fff05728-d97b-47cd-a802-42d56ccfa40b` at `e946c634a7407166cade3f4152a9dca0a41e8fba` |
| Session | `es_944366f0-6f6e-4a12-8936-916bb064429f`, runtime 40.0 s |
| Acceptance run | `acr_4e10403b-c6ed-406a-b35e-f9b8a06cd35a`, run 1, runtime 53 min 26 s, state `passed` |
| Tested commit | `7e30b7c15c70a0c3d7fb168dd95751415da82aac`; commands read from `origin/main` at `e523fbe2494ad58f8c1d743bd8d34142995380cc` |
| Tree hash | `treeBefore` = `treeAfter` = `67c66c1a2b3706475689a92e27206fef62a0a3760961ef13ba5354e2f85fc6da` |
| Publication | `pub_ff6a45b8-1e22-4a43-b6da-bb9af7159490`, state `published`, PR #404 (draft, base `main`, head `os/g15-second-run-full-gates`, one file changed, +23 lines in `docs/autopilot/runbook.md`; merged by the owner afterwards) |

## Window

| | |
|---|---|
| Window id | `apw_9cae42d3-fd32-4374-9bcb-dc91a087da77` |
| Created | 2026-12-09T08:59:25Z by `POST /api/autopilot/windows` with the operator secret |
| Opens / closes | 09:02:25Z / 10:32:25Z, max 2 items |
| Charged | once, at 09:03:47.438Z, the moment the session was admitted |
| Acceptance deadline | 10:30:25Z, bound `window` |

The operator secret was rotated at 07:03Z the same day, before the window was created, because the stored hash did not match any key the owner held. The rotation touched no other state.

## Timeline (UTC)

| Time | Event | Source |
|---|---|---|
| 08:59:25 | window created | request log |
| 09:02:25 | window opens | clock |
| 09:02:48 | attempt `reserving`, then wait attached 09:02:52 | `autopilot_attempts`, `scheduler_events` 1160 |
| 09:03:44 | dispatch reserved, resource `oci-heavy` claimed | `scheduler_events` 1161-1162 |
| 09:03:47 | session started, window charged | `scheduler_events` 1163-1165, `autopilot_window_charges` |
| 09:04:26 | session ended, resource released, attempt settled | `scheduler_events` 1166-1167 |
| 09:04:27 | acceptance run 1 started | `acceptance_runs` |
| 09:04:34 - 09:05:40 | `pnpm install --offline --frozen-lockfile`: exit 0 (1 min 7 s) | `commands_json` |
| 09:05:40 - 09:11:54 | `pnpm typecheck`: exit 0 (6 min 14 s) | `commands_json` |
| 09:11:54 - 09:13:38 | `pnpm lint`: exit 0 (1 min 44 s) | `commands_json` |
| 09:13:38 - 09:57:47 | `pnpm test`: exit 0 (**44 min 9 s**, timeout 45 min) | `commands_json` |
| 09:57:47 | `grep -Fq 'Reading an acceptance run record' docs/autopilot/runbook.md`: exit 0 | `commands_json` |
| 09:57:53 | acceptance `passed`, tree hash equal; publication created | `acceptance_runs`, `autopilot_publications` |
| 09:57:54 / 09:57:57 | push settled ok / PR create settled ok, PR #404 | `autopilot_publication_mutations` 5-6 |
| 09:57:59 | attempt `published`, final | `autopilot_attempts` |

Window open to PR create: 55 min 32 s. Of that, 53 min 26 s was acceptance.

## Restarts

None during the run. The plane was redeployed to `1f675a4` (the fix for the failure below) and its unit started at 08:22:27Z, before the window was created; `NRestarts=0` and there is no `Server listening` line after 08:30Z. Heartbeat pings were sent every 10 minutes from 09:02:32Z to 09:52:32Z with no gap.

## Acceptance run record (closes backlog item `p0-4-acceptance-runner`)

Read 2026-12-09 from `acceptance_runs` (run `acr_4e10403b`, read-only). State `passed`; commands taken from `origin/main` at `e523fbe`; snapshot path recorded; tree hash before equals after; no tree diff and no unknown effects. The writable set was the eleven workspace `node_modules` directories plus the one file `docs/autopilot/runbook.md`. Each of the five commands carries its own exit code, timeout and replay flag. The system journal shows six `accept-as-agent run` calls between 09:00Z and 10:00Z, so the run used the installed wrapper (byte-identical to `setup/accept-as-agent`), which runs every command in a network namespace with only `lo`.

## What failed first, and why (not part of the pass)

Attempts 1 and 2 ran earlier on 2026-12-09, in window `apw_9a6f5741` (07:10:47Z to 08:40:47Z, max 2). Both ended `failed` in acceptance on the first command, `pnpm install --offline --frozen-lockfile`, exit 255: `EPERM: chmod` on `apps/cli/bin/aos.mjs`. The new `apps/cli` package has a bin file, `pnpm install` chmods it, and in the snapshot that file belongs to the plane user and is read-only to the agent user. The runner derived writable `node_modules` directories only. Both charges of that window were spent, and no PR was made. #402 fixed it. Only this full-gate acceptance could have shown the gap; the grep-only run could not.

## Findings

1. **`pnpm test` passed with 51 seconds to spare.** It took 44 min 9 s against the item's 2700 s timeout. The suite is slow, not CPU-bound: the main vitest process had used about 27 s of CPU after 35 minutes. A slower night fails on the timeout alone. Raise the timeout in the backlog item, or find why the suite is this slow under the agent user.
2. **The first attempts burned a whole window on one infrastructure error.** With `maxItems` 2, two failures end the window. A gate item needs a window long enough for 53 minutes of acceptance plus the session; 90 minutes was enough here.
3. **The no-intervention claim is still the request log's.** The log has no caller identity, which the first run already noted.

## Reproduce (read-only)

```
sqlite3 'file:<plane home>/agent-plane.db?mode=ro' \
  "select id,attempt_no,state,reason,created_at,final_at,requeued_at from autopilot_attempts where id like 'apa_5fece407%';
   select id,run_no,state,sha,source_sha,tree_before,tree_after,deadline_at,started_at,ended_at from acceptance_runs where id like 'acr_4e10403b%';
   select commands_json from acceptance_runs where id like 'acr_4e10403b%';
   select * from autopilot_window_charges where window_id like 'apw_9cae42d3%';
   select * from autopilot_publication_mutations where publication_id like 'pub_ff6a45b8%';
   select id,type,at from scheduler_events where id between 1160 and 1167 order by id;"
journalctl --user -u agent-plane-operator.service --since "2026-12-09 08:50" -o cat \
  | jq -R -c 'fromjson? | select(.req.method != null and .req.method != "GET") | {t:(.time/1000|todate), m:.req.method, u:.req.url}'
gh api repos/osovlanski/ai-control-plan/pulls/404 --jq '{draft,state,head:.head.ref,files:.changed_files}'
```
