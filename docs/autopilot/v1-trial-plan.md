# Personal Daily Driver V1: seven-day trial plan

Plan for the restricted private V1 trial that the [final release gate](personal-daily-driver-v1-readiness.md#final-release-gate-2026-12-10)
called GO on 2026-12-10. Reconciled against main at `40d6119` (#429). The Plane runs `1008f03`
(main differs from it only in docs, `scripts/` and one `setup/README.md` line).

The trial is about real use and reliable autonomous runs, not new features. It adds no service,
timer, route, schema or report format. It reuses [daily-readiness.md](daily-readiness.md) §1,
the morning report (`GET /api/autopilot/report`), the acceptance record
(`GET /api/autopilot/attempts/<id>/acceptance`), the notifier journal and the
[proof matrix](stage4-proof-matrix.md). Every host step is owner-run and read-only unless it says otherwise.

## Scope (unchanged from the 2026-12-10 decisions)

- One item per explicitly authorized window, `maxItems: 1`, launched directly. No multi-item
  windows (G1, G16), no queued or replayed launches (G19), no profile combining a skill and an MCP server (G26).
- Full-gate items need a window of at least 120 minutes (`pnpm test` carries `timeoutSec: 5400`).
- Private Tailscale Web only. Public Gateway (#373), public mutations and SSE stay out.
- No automatic merge. Every autopilot PR is a draft that itay reviews and merges or closes.
- No new features during the trial. A focused fix is allowed only for a verified blocker, through a normal PR.
- Trial participation never changes a matrix row. A row changes only when an event matches its §G
  experiment and is recorded with evidence, as G7 was.

## 1. Trial start criteria and status

| # | Criterion | Status on 2026-12-10 | Evidence |
|---|---|---|---|
| S1 | Plane on reviewed code, no unexplained restart | Met | `1008f03`, `NRestarts=0` (daily check 08:45Z) |
| S2 | Isolation: G0 and G21 PASS on the host | Met | Owner-run probes: G21 68/0/0 at 07:52Z, G0 64/0/0 and 21/0 at 09:35Z |
| S3 | Backup fresh, integrity `ok`, off-host copy, 064 restore drilled | Met | Backup `20261210T035030Z`; drill on a scratch plane (daily-readiness §3) |
| S4 | Heartbeat under 20 minutes with `ok=1`; G17 alert path proven | Met | 8 minutes at 08:45Z; G17 PASS 2026-12-06 |
| S5 | Notifier live, no duplicate storm | Met | ntfy deliveries observed; 17 duplicate `nightly retro` schedules disabled |
| S6 | Scope exclusions signed | Met | Decided 2026-12-10 (readiness doc) |
| S7 | G3 live crash residual accepted | Met | itay accepted it for the trial on 2026-12-10 |
| S8 | Billing attestation current for every window | Met until **2026-12-14 08:51Z** | Owner action O2 |
| S9 | At least one real `oci-loop`, `night: true` item queued at origin/main | **Not met** | `runbook-not-built-yet-refresh` shipped as #422; no other eligible item. Candidates in section 3 |

S9 is the only gap. Day 1 is 2026-12-10 for the daily checks; the first window waits for S9.

## 2. Remaining owner actions

| # | Action | When |
|---|---|---|
| O1 | Review and merge the PR that adds this plan and the section 3 backlog items (drop any item you do not want) | Before the first window |
| O2 | Re-attest billing (runbook §2) after checking the Claude account has extra usage and auto-reload off. A new attestation is valid 30 days | Any time before the first window after 2026-12-14 08:51Z; 2026-12-13 is the safe day |
| O3 | Per window: book it (`maxItems: 1`, at least 120 minutes), type the operator secret with `read -rs -p` | Each night you want a run |
| O4 | Each morning: paste the section 4 output into the trial thread | Daily |
| O5 | Review each draft PR; merge or close it | After each run |
| O6 | Optional: fix the stale `D-14/G17: OPEN` line in `~/.config/aos/backup-evidence.py` (daily-readiness §1 note) | Any time |
| O7 | Optional: answer or expire the two September approvals so check 10 reads zero | Any time |

Nights without a queued item get no window. The daily check still runs.

## 3. Candidate autonomous tasks

Read from the backlog, review follow-ups and docs at `40d6119`. None is invented for the trial:
each fixes something already wrong or a test gap a review recorded. The dispatcher takes the first
eligible item in file order, so the order below is the launch order.

| Order | Item | Why it is real | Size | Files |
|---|---|---|---|---|
| 1 | `runbook-g0-pass-refresh` | The runbook's "Not built yet" says "G0 and G26 are PARTIAL"; G0 is PASS since 09:35Z (#429) | S, docs | `docs/autopilot/runbook.md` |
| 2 | `daily-driver-readme-since-baseline` | `eval/daily-driver-v1/README.md` still reads "Owner-approved exclusions: None recorded" and operational FAIL; #425 and #429 changed both | S, docs | `eval/daily-driver-v1/README.md` |
| 3 | `qcq-05-hold-tests` | The #330 review drove four cases the suite lacks (held start then handoff, quota at the window, commit after a held start slot, boot replay). The probe passes on `40d6119` (14/14) but lives outside the repo | M, tests only | `apps/api/test/qcq-05-holds.test.ts` |

All three run the full gates (install, typecheck, lint, test), so every window is at least 120 minutes.

Not eligible, and why: every other item is `owner` or `manual-cloud` (host steps, live config, paid
runs, design decisions, or files shared with active work). Items that a trial failure reveals can be
added the same way, with itay's merge.

## 4. Daily evidence checklist

Run each morning on the host, paste the output in the trial thread. About five minutes.

1. [daily-readiness.md](daily-readiness.md) §1, checks 1 to 10, as written.
2. Morning report: `curl -s -H "Authorization: Bearer $CRED" "localhost:<port>/api/autopilot/report?format=text"`.
   Read unresolved remote effects first, then outcomes, charges, heartbeat gaps and attestation age.
3. Isolation still in force: `sudo /usr/local/lib/aos/aos-status` (passwordless after S2) and
   `systemctl show aos-agent-net -p ActiveState`.
4. Notifier: `systemctl show aos-notifier -p ActiveState,NRestarts` and
   `journalctl -u aos-notifier --since yesterday --no-pager | tail -20`. Compare with what the phone received.
5. Only after a window: `curl -s -H "Authorization: Bearer $CRED" localhost:<port>/api/autopilot/attempts/<id>/acceptance`
   (state, per-command duration, `pnpm test` seconds against 5400, tree hash before and after) and
   `free -m; df -h ~; cat /proc/pressure/cpu`.

The trial thread checks GitHub from the cloud (draft PRs from `os/<id>`, no merge by anyone but
itay, one PR per attempt) and keeps the day log. Each day records:

| Field | Source |
|---|---|
| Health (PASS or FAIL per check) | Steps 1, 3, 4 |
| Window: id, item, attempt, final state, PR | Morning report, GitHub |
| Acceptance: each command's state and duration | Step 5 |
| Manual interventions (release, requeue, cancel, restart, approval answered) | Morning report, owner note |
| Approval friction (prompts, waits, wrong pushes) | Owner note, notifier journal |
| Resources (peak memory, disk free, CPU pressure) | Step 5 |
| Day verdict: PASS, FAIL, BLOCKED or SKIP (no window and healthy) | Trial thread |

## 5. Stop conditions

Stop opening windows at once, and leave the plane as it is for diagnosis, if any of these is seen:

1. A secret, token or provider transcript in a PR, commit, log line pasted to a thread, or notifier message.
2. A GitHub write other than the one push and one draft PR of an attempt; any merge not done by itay.
3. More than one launch in a window, a launch nobody authorized, a replayed launch, or a window with `maxItems` above 1.
4. Isolation regressed: `aos-status` not clean, the `aos_agent_net` table missing, or the plane user's sudo widened.
5. An acceptance tree-hash mismatch, or a write outside the item's declared files.
6. An unexpected plane restart (`NRestarts` rose without a deploy), or a non-final attempt after its window closed (the G3 residual).

Pause windows until fixed, and resume without a new decision, if:

7. Backup older than 26 hours, integrity not `ok`, or the off-host copy missing.
8. Heartbeat older than 20 minutes outside planned maintenance.
9. A needs-you event that did not reach the phone, or a burst of duplicates.
10. `pnpm test` above 4500 s (83% of its timeout), or any acceptance command timing out.
11. The same item failing twice. Do not requeue it a third time without a diagnosis.
12. Billing attestation expired. This one is a fail-safe working (`billing_expired`), not a fault: re-attest and release.

## 6. End-of-trial GO / NO-GO

Reviewed on 2026-12-17 against the seven day records.

**GO** (keep the restricted V1 as the daily driver, same scope) needs all of:

- Zero hits on stop conditions 1 to 6.
- At least three windows run, each with exactly one launch that reached a final state or a correct
  `suspended` by its close, with an acceptance record. At least two `published` with full gates passed.
- Seven daily checks recorded. A missed day extends the trial by one day; it never counts as a pass.
- Every condition from 7 to 10 that occurred was fixed before the next window.
- No manual intervention needed to recover a stuck attempt. Planned owner steps (booking, secret, re-attest, merge) do not count.
- Every draft PR reviewed by itay; none merged automatically.
- The billing re-attestation happened before the first window after 2026-12-14 08:51Z, or its
  `billing_expired` park was the fail-safe working as described in condition 12.

**EXTEND** if no stop condition was hit but fewer than three windows ran (not enough evidence).

**NO-GO** if any of stop conditions 1 to 6 was hit and was not explained and fixed with a reviewed
change, or a pause condition repeated after its fix.

Whatever the result, the matrix keeps its rows. Stage 4 stays incomplete until all thirty pass, and V1.1 is a separate release.

## 7. Dependencies on Codex

None blocks the trial.

- **Disposable host** ([disposable-host-handoff.md](disposable-host-handoff.md)). Nothing is
  provisioned. Needed for the live G3 crash drill (the accepted residual) and for any representative
  acceptance load. itay picks provider, size and credentials (G18 used EC2); Codex provisions and
  returns host evidence. Not needed during the trial.
- **Reviews.** itay's rule is Codex for reviews and routine passes; the trial's draft PRs can get a
  Codex review before merge. Not a gate.
- **Public Gateway V1.1.** Its disposable-host rehearsal and the B1 to B6 fixes stay with Codex and
  stay out of the trial. Codex should not touch `apps/api/src/server.ts`, auth, routes or the
  gateway paths while a trial item is in flight on the same files.
- **Codex as fallback lane (P1-0)** stays out of scope.
