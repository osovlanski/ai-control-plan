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
