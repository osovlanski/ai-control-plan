# Stage 4 proof matrix: G0 to G29

One row per experiment in `docs/agentic-os-auto-copilot-plan.md` §G. The plan's rule is: **overall PASS only when all thirty pass.** Stage 4 exit is the whole matrix (backlog item `p0-7-replacement-drill`), so this table is the checklist.

**Stage 4 is not complete.** Of 30 rows, 13 are PASS, 1 is PARTIAL, 13 are TEST ONLY and 3 are OPEN. No row is currently FAIL, but G26 was FAIL on the host and has been only partly re-driven.

Reconciled 2026-12-09 at `5081995` (#405) against the OCI host, read-only: no row changed status. Compiled 2026-12-08 from the repo at `b08a036` (#382), the host evidence in `g15-first-loop.md`, the P0-A2 and P0-3 drive results, the Stage 4 backlog notes and the project-memory log. Tests were re-run in this pass: `autopilot-core`, `autopilot-dispatch`, `autopilot-publications`, `acceptance-run`, `host-admission`, `agent-user`, `autopilot-restore` and `autopilot-heartbeat` (8 files, 148 tests, all passing). Re-run before relying on a TEST ONLY row.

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
| G0 | Isolation, provider path: agent user cannot read secrets or call operator routes | PASS | `p0-a2-host-drive-results.md` (G0): every read refused, loopback dropped, `autopilot.operate` routes 403 for the ordinary credential. The plane user still has blanket sudo (open owner decision), which the drive did not test | 2026-11-12 |
| G1 | 3 items from an empty queue in one window; a 4th refused "window count" | OPEN | The refusal exists (`autopilot.ts`, "window count"); no test or drive runs three items and a refused fourth. No `oci-loop` item has been night-eligible since #270 except the single #380 item | open |
| G2 | `/start` with compare/race (legacy and composed), replay, `/restart`, handoff, failover, K11 | TEST ONLY | `apps/api/test/autopilot-core.test.ts` (lifecycle invariants, typed refusals). No live drive of handoff, failover or K11 continuation under the autopilot | 2026-12-08 |
| G3 | `kill -9` the plane with an attempt in each of six states, then restart | OPEN | No record. The G20 drive killed the plane once, during a running session (see G20). The #380 run had no crash | open |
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
| G21 | Isolation, repository path: modified test and acceptance command cannot reach plane files, loopback or network | PASS | `p0-a2-host-drive-results.md` (G21): task check skipped for the agent user, every read refused, loopback dropped. Step 4, "acceptance has no network", was deferred to the acceptance runner and no re-drive is recorded; the drive notes that HTTPS to any host was still open at the agent user's egress rule | 2026-11-12 |
| G22 | Each refusal reason on repeated sweeps: no claim leak, `autoWakes` unchanged | TEST ONLY | `autopilot-core.test.ts` (typed refusals, G4 and G22) | 2026-12-08 |
| G23 | Lineage: stale local HEAD; verified SHA not descending from the reservation; restore after publication | TEST ONLY | `autopilot-dispatch.test.ts` and `autopilot-publications.test.ts` (G23). Live reuse of a stale reservation was fixed during the #270 attempts | 2026-12-08 |
| G24 | Lifecycle: two concurrent reconciliations; crash between create-ref and task insert; final attempt's task | TEST ONLY | `autopilot-core.test.ts` and `autopilot-dispatch.test.ts` (G24) | 2026-12-08 |
| G25 | Stop now during a run and during acceptance; acceptance that would cross the close | TEST ONLY | `acceptance-run.test.ts` (G25) | 2026-12-08 |
| G26 | Composed Claude session as the agent user with a real skill and MCP server; dispose; restart recovery | PARTIAL | FAIL on 2026-11-13 (`p0-a2-host-drive-results.md`): built-in `cc-plugin-*` plugins judged foreign. Fixed in `36d952d` (#169). The #380 session (live, composed) shows `runtime_plugins` ok ("only agent-plane-profile loaded"), `runtime_skills` ok (1 profile skill), `runtime_mcp` ok with **0** profile servers, and the profile removed on dispose. Not shown: a skill **and an MCP server** together, and restart recovery of a composed run | 2026-12-08 |
| G27 | Cockpit bundle service down; `requireRevision` false at start | TEST ONLY | `autopilot-core.test.ts` (autopilot start, G27; composition_unavailable) | 2026-12-08 |
| G28 | Acceptance replay: crash in a non-replay-safe command; tree-hash mismatch blocks | TEST ONLY | `acceptance-run.test.ts` (G28). The live acceptance runs recorded tree hash before and after, equal | 2026-12-08 |
| G29 | Uncertain PR create: lost response adopted by marker; never-landed waits for itay; delayed create after `retry` reported as duplicate | PASS | `autopilot-publications.test.ts` (G29) on the fake GitHub, as §G prescribes. No live uncertain create has occurred | 2026-12-08 |

## What this says

- **Proven on the host:** G0, G7 (once), G8 (gate), G15, G17, G18, G20, G21 (with the deferred step), and the live halves of G10 to G12.
- **Written and unit-tested, not driven on the host** (13 rows, the largest block): G2, G4, G5, G6, G9, G14, G19, G22 to G25, G27, G28. Each needs the plan's live experiment, or the owner may record a named exclusion with a reason.
- **Needs real work:** G1 (three-item window), G3 (crash in each state), G16 (a real night with three items). G16 also needs a queue of night-eligible `oci-loop` items, which the backlog does not have.
- **G26** needs one more run with a skill and a profile MCP server, plus a restart during it.
- **G15 caveat** (grep-only acceptance) and **G21 caveat** (acceptance with no network) are the two PASS rows most likely to be challenged. The second G15 run (#404, 2026-12-09, `g15-first-loop.md`) closed the first caveat. #404 was merged by the owner afterwards.
- **Deployed revision (2026-12-09, read on the host):** the live plane runs `1f675a4` (#402 merge), started 08:22:27Z, `NRestarts=0`, 64 migrations (last `064_remote_auth_audience.sql`). Main at `5081995` differs from it only in the public gateway, Web, core public-mission types and docs; nothing under `apps/api/src/modules`, `apps/api/src/db/migrations` or `setup/` changed, so the rows above hold for the live build. The 196-commits-behind note from the first G15 run no longer applies.
- **G21 egress, as configured on 2026-12-09:** acceptance commands run through `accept-as-agent` (a network namespace with only `lo`); the installed wrapper is byte-identical to `setup/accept-as-agent`, and the #404 acceptance went through it (six `accept-as-agent run` calls). Agent *sessions* still run under the `aos_agent_net` rule, which accepts TCP 443 to any address. This is configuration, not a re-drive of G21 step 4, so G21's caveat stands.

## Proposed V1 exclusions

**Proposed by Claude, pending itay's sign-off. Not accepted.** Nothing below changes a row's status, and Stage 4 and G15 are not complete. If itay accepts, record the decision with a date in the Status column of each row and in `p0-7-replacement-drill`.

| # | Proposal | Reason |
|---|---|---|
| G16 | Exclude from V1 | No recorded evidence, and a real three-item night is not needed for daily use: the backlog has no queue of night-eligible `oci-loop` items to run it on. Revisit when the queue is routinely more than one item deep. |
| G19 | Exclude from V1 | No recorded evidence beyond unit tests, and not needed for daily use. Revisit before any run that depends on a provisioning wait. |
| G26 | Named exclusion **until re-run** | The host FAIL of 2026-11-13 was fixed in `36d952d` (#169) but not re-driven with a skill and a profile MCP server together. Re-run it after the plane is redeployed to current main, then replace the exclusion with the result. |

**Not proposed for exclusion:** G1 (three-item window) and G3 (`kill -9` in each attempt state) stay OPEN as real gaps. The second G15 run with full-gate acceptance (`g15-second-run-full-gates`) passed on 2026-12-09 as #404.

## Maintenance

Update a row only with a new date and an evidence link. Do not mark a row PASS from a PR body: check the diff, the tests and the host. Keep hostnames, ports, tokens and transcripts out of this file.
