# Stage 4 proof matrix: G0 to G29

One row per experiment in `docs/agentic-os-auto-copilot-plan.md` §G. The plan's rule is: **overall PASS only when all thirty pass.** Stage 4 exit is the whole matrix (backlog item `p0-7-replacement-drill`), so this table is the checklist.

**Stage 4 is incomplete.** Of 30 rows, 11 are PASS, 3 are PARTIAL, 15 are TEST ONLY and 1 is OPEN. The current host isolation findings and the proposed V1 release decisions are in [Personal Daily Driver V1 readiness](personal-daily-driver-v1-readiness.md).

Reconciled on 2026-12-09 against main at `63c61c0` (#408), the #406 reconciliation, the isolated G1 and G3 drills (#407 and #408), the B5 plan (#409) and a read-only check of the deployed host. The 148 targeted tests cited by #406 were run in that earlier reconciliation.

## Status words

| Status | Meaning |
|---|---|
| PASS | Observed on the OCI host with the evidence cited. For the rows the plan assigns to a fake GitHub (G10 to G13, G29), a passing run against that fake is the experiment, so it counts. |
| PARTIAL | Some of the pass condition was observed; the rest was not. Not a pass. |
| TEST ONLY | The behaviour is covered by automated tests with a fake provider or fake host, and no host drive of the experiment is recorded. This is **not** proof under §G. |
| FAIL | Observed failing. |
| OPEN | No evidence found. |

The date is when the evidence was produced.

## Matrix

| # | Experiment (short) | Status | Evidence | Date |
|---|---|---|---|---|
| G0 | Isolation, provider path: agent user cannot read secrets or call operator routes | PARTIAL | The [November host drive](p0-a2-host-drive-results.md) refused the tested reads and ordinary-credential operator routes. The December 9 check found the active agent egress table absent and the Plane user still granted passwordless ALL. Repeat the isolation drive after the owner restores and verifies the boundary. **Update 2026-12-09 (owner-run on the box, output pasted in the project thread; no Claude host access):** the egress table was restored by `aos-setup` from main at #409 (HTTPS only to Anthropic's fixed ranges), `aos-status` was clean, and the agent user was refused `example.com` in 49 ms while the plane user still got a 200. A Claude call as `aos-agent` through `run-as-agent` returned. An earlier timed rollback had removed the table and the plane's sudo lines and `aos-setup` restored them; that is recorded in the B5 plan. **Update 2026-12-09 21:17Z (owner-run, same channel):** S2 in [least-privilege-plan.md](least-privilege-plan.md) is installed. With the password cache cleared, both sudo probes required a password; the plane's two wrapper lines and `aos-status` ran without one; the timed restore job was removed. **Update 2026-12-10:** the live run this row was waiting for happened. The autopilot ran `runbook-not-built-yet-refresh` (attempt `apa_a6a5d23d`, state `published`, draft PR #422) in window `apw_06527433` on the plane at `1008f03`, after S2. Acceptance ran install, typecheck, lint and test in the offline snapshot, all passed, so the agent and acceptance wrappers launched with no password prompt. Still open: a repeat of the secret-read and operator-route checks under the new rules, so the row stays PARTIAL. | 2026-12-10 |
| G1 | 3 items from an empty queue in one window; a 4th refused "window count" | TEST ONLY | [#407 isolated drill](g1-window-limit-evidence.md): three serial launches and charges, fourth refused at selection and launch checks, no leaked reservations or claims. OCI drive pending. | 2026-12-09 |
| G2 | `/start` with compare/race (legacy and composed), replay, `/restart`, handoff, failover, K11 | TEST ONLY | `apps/api/test/autopilot-core.test.ts` (lifecycle invariants, typed refusals). No live drive of handoff, failover or K11 continuation under the autopilot | 2026-12-08 |
| G3 | `kill -9` the plane with an attempt in each of six states, then restart | TEST ONLY | [#408 isolated drill](g3-crash-drill.md): all six states with the boot reconciliation fix. Live scope deadline, exit evidence and safe continuation remain to be driven. The running Plane predates #408. | 2026-12-09 |
| G4 | Recovered reservation after 07:00 or with the autopilot stopped is refused before any adapter call | TEST ONLY | `autopilot-core.test.ts` (typed refusals at the early check, G4 and G22) | 2026-12-08 |
| G5 | Launch at 06:50; session ends by 07:00 minus grace; attempt suspended; resumed next window | TEST ONLY | `autopilot-core.test.ts` (windows and attempt budget). No live window-cut run | 2026-12-08 |
| G6 | Continuation and failover inside one attempt stay within the attempt budget | TEST ONLY | `autopilot-core.test.ts` (one budget across sessions) | 2026-12-08 |
| G7 | Yesterday's quota-parked attempt woken tonight is charged once, tonight, at launch | PASS | Live, incidental: the #380 attempt was re-parked on a seven-day quota bucket on 2026-12-06 and woken on 2026-12-08. `autopilot_window_charges` holds one row, for the 12-08 window, written at the launch instant; the 12-06 window was never charged (`g15-first-loop.md`). One instance, not a designed drill | 2026-12-08 |
| G8 | Host gate: child alive after settlement, process moved to another cgroup, unreadable `cgroup.events`, low disk each refuse the next launch `host_busy` | PASS | Gate with real probes in all four cases: `p0-3-host-drive-results.md`. Through the launch check: `host-admission.test.ts` ("refuses host_busy in all four G8 cases"). Refusal through a live autopilot task was not driven (no route created an attempt then) | 2026-11-13 |
| G9 | Approval pause; denial and expiry cancel the session and block the attempt | TEST ONLY | `autopilot-core.test.ts` (approvals in an unattended run). A real approval expiry blocked an attempt on 2026-11-14 (log, P0-6), before the `autopilot.approvalMode` fix; it was not a drive | 2026-12-08 |
| G10 | Acceptance: empty plan, missing acceptance, FAIL, PASS, crash mid-command, writer touching the worktree | PASS | Fake run: `acceptance-run.test.ts` (G10). Live on the real wrapper: FAIL (attempts 14 and 16), PASS (attempt 17 and #380 run 1, tree hash unchanged). The crash and writer cases are test-only | 2026-12-08 |
| G11 | Reservation on fake GitHub: retry, lost 201, other lane, manual race | PASS | `autopilot-dispatch.test.ts` (reservation on fake GitHub, G11). Live reservations: created for #380, reused for #270 | 2026-12-08 |
| G12 | Publication on fake GitHub: delayed push, stale lookup, 401 | PASS | `autopilot-publications.test.ts` (G12). Live push and PR create, one mutation each, no duplicates (#380) | 2026-12-08 |
| G13 | Closed PR, merged PR, branch moved, head changed, wrong base, missing marker | PASS | `autopilot-publications.test.ts` (G13) | 2026-12-08 |
| G14 | Stale restore after a push and a PR; a deleted worktree | TEST ONLY | `autopilot-restore.test.ts` (boots stopped, start refused until a complete report is read, refs, PRs, worktrees and attempts reconciled). The G18 restore on a replacement host matched nine refs and the PR #270 marker with zero problems, but that was not this experiment | 2026-12-08 |
| G15 | Real Claude: one item end to end to a draft PR, no human step | PASS | `g15-first-loop.md`. First run (#380): loop shape, acceptance was a four-phrase `grep`. Second run (#404, 2026-12-09): acceptance ran install, typecheck, lint and test in the offline snapshot, all exit 0, tree hash equal, no write call after window open. `pnpm test` took 44 min 9 s of a 45 min timeout | 2026-12-09 |
| G16 | Real night: 3 items queued at 22:50; morning report shows 3 outcomes | OPEN | No record; windows to date allow one item and the queue has had at most one night-eligible item | open |
| G17 | Plane stopped 20 min inside a window; external alert received | PASS | Backlog `p0-7-restore-reconcile` and log 2026-12-06: plane stopped 11:18:55Z, DOWN delivered 11:26:42Z, restarted 11:39:03Z, UP delivered 11:49:10Z, 10-minute cadence after. Delivery times are as recorded in the backlog; not re-checked from the host | 2026-12-06 |
| G18 | Replacement-host restore drill; old host's token revoked | PASS | Backlog `p0-7-replacement-drill` and log 2026-12-06: restore on EC2, reconciliation in 173.4 s, nine refs, marker match for #270, zero problems, report read at +425.5 s, old token's push dry run HTTP 401 | 2026-12-05 |
| G19 | Final check during provisioning and while queued for a slot; replayed request gets a recomputed deadline | TEST ONLY | `autopilot-core.test.ts` (the final check, after provisioning) | 2026-12-08 |
| G20 | Kill the plane during a real running session; scope stopped by the close timer; slice empty | PASS | `p0-3-host-drive-results.md`: plane `kill -9` at 18:42:52Z, close timer stopped the scope at 18:59:00Z, `aos-close: slice empty`. The `RuntimeMaxSec` variant was not run | 2026-11-13 |
| G21 | Isolation, repository path: modified test and acceptance command cannot reach plane files, loopback or network | PARTIAL | The [November host drive](p0-a2-host-drive-results.md) skipped the native verifier, refused the tested reads and dropped host loopback. #404 used the offline wrapper. The full acceptance denial probe is outstanding and the active agent egress table was absent at the December 9 recheck. **Update 2026-12-09:** the agent egress table is restored and narrowed to Anthropic's ranges (owner-run checks, see G0). This does not re-drive acceptance step 4: acceptance runs in `accept-as-agent`'s offline namespace, still unprobed. | 2026-12-09 |
| G22 | Each refusal reason on repeated sweeps: no claim leak, `autoWakes` unchanged | TEST ONLY | `autopilot-core.test.ts` (typed refusals, G4 and G22) | 2026-12-08 |
| G23 | Lineage: stale local HEAD; verified SHA not descending from the reservation; restore after publication | TEST ONLY | `autopilot-dispatch.test.ts` and `autopilot-publications.test.ts` (G23). Live reuse of a stale reservation was fixed during the #270 attempts | 2026-12-08 |
| G24 | Lifecycle: two concurrent reconciliations; crash between create-ref and task insert; final attempt's task | TEST ONLY | `autopilot-core.test.ts` and `autopilot-dispatch.test.ts` (G24) | 2026-12-08 |
| G25 | Stop now during a run and during acceptance; acceptance that would cross the close | TEST ONLY | `acceptance-run.test.ts` (G25) | 2026-12-08 |
| G26 | Composed Claude session as the agent user with a real skill and MCP server; dispose; restart recovery | PARTIAL | FAIL on 2026-11-13 (`p0-a2-host-drive-results.md`): built-in `cc-plugin-*` plugins judged foreign. Fixed in `36d952d` (#169). The #380 session (live, composed) shows `runtime_plugins` ok ("only agent-plane-profile loaded"), `runtime_skills` ok (1 profile skill), `runtime_mcp` ok with **0** profile servers, and the profile removed on dispose. Not shown: a skill **and an MCP server** together, and restart recovery of a composed run | 2026-12-08 |
| G27 | Cockpit bundle service down; `requireRevision` false at start | TEST ONLY | `autopilot-core.test.ts` (autopilot start, G27; composition_unavailable) | 2026-12-08 |
| G28 | Acceptance replay: crash in a non-replay-safe command; tree-hash mismatch blocks | TEST ONLY | `acceptance-run.test.ts` (G28). The live acceptance runs recorded tree hash before and after, equal | 2026-12-08 |
| G29 | Uncertain PR create: lost response adopted by marker; never-landed waits for itay; delayed create after `retry` reported as duplicate | PASS | `autopilot-publications.test.ts` (G29) on the fake GitHub, as §G prescribes. No live uncertain create has occurred | 2026-12-08 |

## What this says

- #406 retired `p0-4-acceptance-runner`, `g15-first-loop-live` and `g15-second-run-full-gates` from the active backlog. [#404 evidence](g15-first-loop.md#g15-second-run-full-gate-acceptance-pr-404) closes G15, including the earlier grep-only acceptance caveat. G17 and G18 retain their December proof.
- G8 proved the host predicate with real probes and G20 proved the close timer on the scratch Plane. Current-service refusal and the `RuntimeMaxSec` recovery path still need evidence for V1.
- The running Plane at the December 9 check was `1f675a4` (#402), started at 08:22:27 UTC, with zero unit restarts and 64 applied migrations. The #408 recovery fix and #409 repository changes are on main. A #409 rules file was on disk, while the egress unit was disabled and its table absent in the running kernel. See the [dated checks](personal-daily-driver-v1-readiness.md#read-only-host-evidence).
- Full Stage 4 still requires all 30 experiments. The [V1 release decisions](personal-daily-driver-v1-readiness.md#owner-decisions) propose scope limits for G16, G19 and G26. Owner decisions belong with the V1 scope and leave the experiment verdicts intact.

## Maintenance

Update a row only with a new date and an evidence link. Do not mark a row PASS from a PR body: check the diff, the tests and the host. Keep hostnames, ports, tokens and transcripts out of this file.
