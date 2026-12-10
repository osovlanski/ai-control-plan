# Personal Daily Driver V1 readiness

**Final release gate, 2026-12-10: GO for the seven-day private trial of the restricted V1 scope.**
The G0 provider-path probe printed PASS on the host at 09:35Z. See [Final release gate](#final-release-gate-2026-12-10).
Public Gateway (V1.1) is a separate release and is **NO-GO**.

History. Evidence collected December 9, 2026, against main at `63c61c0` gave **FAIL for unattended
V1**: the host had no active agent egress table, the Plane account kept passwordless global sudo,
and the latest verified backup predated the G15 window. The updates below record how each finding
was closed; the December 9 host evidence further down is kept as it was observed.

**Evening update, 2026-12-09 (owner-run on the box, output pasted in the project thread; no Claude
host access).** Three findings below are superseded; the verdict stays FAIL until the open items pass.

- Egress: the agent table was re-applied at 20:47Z and holds (S1). Sudo: the plane user's passwordless
  ALL grant was narrowed at 21:15Z (S2). See [least-privilege-plan.md](least-privilege-plan.md).
- Backup: a manual backup at 21:41:21Z had integrity `ok`, last migration `064_remote_auth_audience.sql`,
  and its encrypted off-host upload completed. The evidence job's HeadObject check of it was not re-run.
- Notifier: installed on the host with the ntfy sink, enabled at boot; a restart sent no duplicate.
  See [notifier.md](notifier.md).
- Still open at the time of the evening update: proof that the running Plane includes #408, a live
  autopilot run with no password prompt (G0), the acceptance-network probe (G21), a restore drill of a 064 backup.

**Morning update, 2026-12-10 (owner-run on the box, output pasted in the project thread; no Claude
host access).** This records evidence. The verdict above is the reconcile thread's call, not changed here.

- #408 is deployed: the Plane runs `1008f03` since 2026-12-09 22:16Z, `NRestarts=0`. Main differs from it only by docs and `scripts/` plus one line in `setup/README.md`.
- G0 live run: window `apw_06527433` (01:00 to 03:00Z) ran `runbook-not-built-yet-refresh` through the wrappers after S2 with no password prompt. See the matrix.
- G21: the owner-run probe passed (68 pass, 0 fail, 0 warn). See [g21-acceptance-probe.md](g21-acceptance-probe.md) and the matrix.
- The ten checks of [daily-readiness.md](daily-readiness.md) §1 were healthy at 08:45Z: heartbeat 8 minutes old with `ok=1`; backup `20261210T035030Z` with integrity `ok`, migration 064 and the off-host copy; evidence job and both timers on schedule; no non-final attempt; the last window closed; backlog `PASS` with one night-eligible item; only the two known September approvals pending.
- Notifier: live deliveries observed (see [notifier.md](notifier.md)).
- Found and fixed: 17 duplicate user schedules `nightly retro` (cron `30 2 * * *` UTC) created 17 tasks every night that parked at `WAITING_INPUT` and sent about 17 pushes. The owner disabled all 17 and cancelled the 17 parked tasks (HTTP 200 each); no waiting task remained.
- The 064 restore drill passed on a scratch plane (details in [daily-readiness.md](daily-readiness.md) §3). The billing attestation in the restored data expires 2026-12-14 08:51Z.
- Still open after the morning update: the G0 secret-read and operator-route repeat. The scope sign-off is recorded below (decided 2026-12-10) and the trial call is the final release gate.

## Final release gate (2026-12-10)

Reconciled against main at `2cb1e54` (#428), the deployed Plane `1008f03` (main differs only in docs,
`scripts/` and one `setup/README.md` line), the matrix and the owner-run host captures cited above.
No Claude session had host access; every host fact here is an owner paste.

**Verdict: GO** for seven days of real use of the restricted private V1. The one condition (the G0
host probe) was met at 09:35Z. The scope is the one decided on 2026-12-10: one item per explicitly authorized window,
launched directly, no multi-item nights, no profile combining a skill and an MCP server, private
Tailscale Web only. Stage 4 stays incomplete (13 PASS, 1 PARTIAL, 15 TEST ONLY, 1 OPEN); the trial
does not change any row.

| Area | Status for the trial | Evidence |
|---|---|---|
| G0 provider-path isolation | Ready. The owner ran [g0-provider-probe.md](g0-provider-probe.md) on the host at 09:35Z as the plane user (wrapper byte-identical to main's copy, S2 in force, 41 plane files named, 12 host listeners): part A 64 pass, 0 fail, 0 warn; part B 21 pass, 0 fail, autopilot state unchanged. The matrix row is PASS. | matrix G0 |
| G21 repository-path isolation | Ready | Owner-run probe 68/0/0, matrix G21 PASS |
| G19, restricted workflow | Ready for one directly launched item; queued and replayed launches stay excluded | See [G19 restricted workflow](#g19-restricted-workflow) |
| G3, G8, G20 lifecycle | Ready with one named residual | See [Lifecycle](#lifecycle-g3-g8-g20) |
| Backup and restore | Ready | Nightly 03:50Z backup with integrity `ok`, migration 064 and the off-host copy; the 064 restore drill passed on a scratch plane ([daily-readiness.md](daily-readiness.md) §3) |
| Heartbeat | Ready | 8 minutes old with `ok=1` at the 08:45Z check; G17 alert path PASS on 2026-12-06 |
| Notifier | Ready | ntfy sink live, `needs you` and morning-report pushes received on the phone, no duplicates ([notifier.md](notifier.md)). Per-sink retry against a real outage is not observed |
| Billing attestation | **Expires 2026-12-14 08:51Z**, inside the trial | After that a launch parks `billing_expired` (fail-safe, typed). Re-attest before the first window after it (runbook §2) |
| Acceptance capacity | Ready with margin rules | Full-gate items carry `timeoutSec: 5400` on `pnpm test` and need a window of at least 120 minutes ([g15-acceptance-capacity.md](g15-acceptance-capacity.md)); the 01:00-03:00Z window run passed |
| Noise | Fixed | 17 duplicate `nightly retro` schedules disabled, their tasks cancelled |

### G19 restricted workflow

The approved exclusion keeps G19 only for a single item launched directly, with a proven stop,
deadline and refusal path. What is proven, and where:

- **Single item, launched directly.** Window `apw_06527433` (`maxItems` 1) launched
  `runbook-not-built-yet-refresh` once (attempt `apa_a6a5d23d`, `published`, PR #422), no slot wait, no replay.
- **Stop.** `POST /api/autopilot/stop` with `now` cancels the running session through
  `scheduler.cancel` and stops acceptance (`apps/api/src/server.ts`, stop route). On the host a
  cancel removed the agent scope within 2 s (November 12, [p0-a2 results](p0-a2-host-drive-results.md)),
  and the close timer stopped a scope with the Plane killed (G20). The route itself against a live
  autopilot attempt is TEST ONLY (G25).
- **Deadline.** Every agent scope carries `RuntimeMaxSec` from `run-as-agent` (observed on the host),
  and `aos-close` stops every agent scope at the window's close without the Plane (G20 PASS). The
  deadline handed to the session is TEST ONLY (G5); the `RuntimeMaxSec` cut itself was not observed live.
- **Refusal.** The host gate refuses `host_busy` with real probes in all four G8 cases; a restored
  plane refused start until the report was read (064 drill); the operator routes refuse the
  ordinary credential (G0 probe, part B). The other typed refusals are TEST ONLY (G4, G22).

Judgement: enough for one directly launched item a night. The stop and the deadline each have two
independent bounds that were seen working on the host. Out of scope until evidence: a launch that
waited for a slot, a replayed request, a start during provisioning (the G19 experiment itself).

### Lifecycle (G3, G8, G20)

- #408 (boot reconciliation of a `running` attempt) is deployed: the Plane runs `1008f03`.
- G8 PASS and G20 PASS stand. G3 stays TEST ONLY: the six-state `kill -9` drill ran against a real
  child process, not on the host.
- **Residual:** a Plane crash during a live running attempt has not been driven on the host
  (host exit evidence and reconciliation of that attempt). The earlier proposal listed it as
  required before unattended execution. For a one-item trial it is bounded: the scope dies at
  `RuntimeMaxSec` or the window close without the Plane (G20), #408 suspends the attempt at boot,
  `NRestarts` has stayed 0, and daily check 7 (non-final attempts) shows a stuck attempt each morning.
  itay accepted this residual for the seven-day trial on 2026-12-10 (decision card in the project
  thread); the live drill belongs on the disposable host ([disposable-host-handoff.md](disposable-host-handoff.md)).

### Minimum owner actions

1. Re-attest billing before the first window after 2026-12-14 08:51Z.
2. Each trial night: one window, `maxItems` 1, at least 120 minutes; the five-minute check of
   [daily-readiness.md](daily-readiness.md) §1 the next morning.

The trial itself (start criteria, candidate items, daily evidence, stop conditions, the end-of-trial
GO/NO-GO) is planned in [v1-trial-plan.md](v1-trial-plan.md).

### Not part of this release: Public Gateway (V1.1)

**NO-GO.** The #373 gateway is merged as a local-only prototype with review findings B1 to B6 open.
It must not be deployed or exposed until the V1.1 redesign passes review. Public mutations and SSE
stay held. The V1 phone path is the private Tailscale Web link. Nothing in this gate is evidence for V1.1.

[Stage 4](stage4-proof-matrix.md) requires all 30 proof experiments. G15, G17 and G18 have
recorded passes. The table below proposes a V1 scope of one item per explicitly authorized
window for private personal use. Public Web and ingress are tracked by Codex.

## Owner decisions

| Decision | Evidence required to clear it | Proposed V1 scope |
|---|---|---|
| Host isolation (G0, G21, B5) | Restore and verify the loaded per-user egress control and narrow the Plane's sudo grant. Recheck provider API and OAuth refresh, blocked destinations, acceptance network and Plane-file denial, and working backup and heartbeat. Verify final effective sudo and firewall state after the rollback deadline. | Required before unattended use. Review the residual DNS channel and the provider's access to task data. |
| Host lifecycle and recovery (G3, G8, G20) | Verify the deployed revision contains #408. In a dedicated systemd environment, prove scope termination, exit evidence and safe reconciliation after a lost running session. Check that a busy host refuses dispatch, an empty slice releases it, and close and stop cannot leak a scope. | Required before unattended execution. The six-state fake drill already exists. |
| Window accounting (G1) | #407 covers three charges, fourth-item refusal and cleanup in isolation. A host-backed multi-item window still requires queue fixtures and approval. | Keep multi-item windows disabled until the owner approves the scope and the drive. Keep G1 in Stage 4. |
| Recoverability (G14, G17, G18) | Verify an encrypted off-host backup after the accepted work, its compatible schema, and a readable reconciliation and fencing procedure. Check the report, outstanding effects and heartbeat freshness before a window. | Reuse the existing channel and recovery architecture. Re-drive G14 if recovering from a stale pre-publication archive must be supported at launch. |
| Acceptance capacity | Measure representative stock full-gate runs with the deployed offline executor, per-package timings and CPU, memory, I/O and store pressure. Use the measured deadline margin to choose a supported window and host capacity. | Full gates for unattended publication. The single G15 pass with 51 seconds of test margin is insufficient to establish reliable cadence. |
| Operator attention (#381) | Until notifier activation is approved and verified, establish a manual inbox and morning report check. If unattended alerting is required for launch, approve a sink and verify delivery, restart deduplication and per-sink retry. | Keep deep links disabled until the origin is approved. |
| G16 | Whole-night throughput and the morning report under three real items remain unproved. | Propose deferring real multi-item nights and revisit when the queue warrants them. |
| G19 | Tests cover the final check. The host experiment during provisioning, slot wait and materialized-request replay is outstanding. Stop and deadline risk also exist with one item. | Propose deferring the full experiment only for a restricted workflow with a proven stop, deadline and refusal path. Keep queued or replayed launches outside that scope pending evidence. |
| G26 | Live composition demonstrated one skill and zero profile MCP servers. Startup, disposal and restart with both assets remain outstanding. | Propose deferring profiles that combine a skill and MCP server until the composed recovery drill passes. |

The owner decides V1 scope and exclusions. Every Stage 4 experiment retains its evidence status.

### Decided 2026-12-10

itay approved these V1 scope exclusions in the project thread. They limit what V1 promises; they
do not change any experiment's status in the [proof matrix](stage4-proof-matrix.md), and full
Stage 4 still needs all thirty rows.

- **G16 deferred.** No real multi-item nights in V1. Revisit when the queue warrants it.
- **G26 deferred.** No profile that combines a skill and an MCP server until the composed recovery drill passes.
- **G19 deferred except for one restricted workflow:** a single item, launched directly, with a proven stop, deadline and refusal path. Queued or replayed launches stay out of scope until there is evidence.
- **Multi-item windows stay off.** One item per explicitly authorized window; G1 stays TEST ONLY.
- **Public mutations and SSE stay held**, and the #373 gateway stays local-only until the V1.1 redesign.

## Read-only host evidence

As observed on December 9, before S1, S2 and the #408 deploy; kept for the record. Current state is in the updates at the top and in the final release gate.

- The Plane service was active with zero unit restarts. Its working-directory checkout was clean
  at `1f675a4` (#402) and the process started at 08:22:27 UTC. The live ledger had 64 migrations
  through `064_remote_auth_audience.sql`, matching the migration tree at `63c61c0`. The observed
  Autopilot state was `running` with its latest window closed at 10:32:25 UTC and no non-final attempt.
- The root-owned egress file matched #409. The service journal showed start at 11:10:47 UTC and
  stop at 11:20:00 UTC. At the recheck, the service was disabled and inactive,
  `nft list table inet aos_agent_net` reported no table, and `/etc/sudoers.d/aos` was absent.
  The broad grant came from `90-cloud-init-users`. The agent close timer remained active.
  Establish the cause of the stop before an owner-operated rollout. The service's stop action
  deletes the table, and the existing timed rollback can remove both the table and the wrapper grants.
- The latest verified local backup was from 08:21:53 UTC. Its SQLite integrity check returned
  `ok` and the SHA-256 matched the manifest. The off-host hook packages the database and
  manifest with `age`. A read-only OCI list and instance-principal HeadObject confirmed the
  corresponding encrypted object, 13,387,144 bytes, modified at 08:21:56 UTC. The only other
  December 9 object was the scheduled backup at 03:50:05 UTC. The scheduled evidence
  collector independently verified that object. The timer was enabled and waiting for
  December 10 at 03:49:44 UTC. The existing `aos-oci-ops` status publisher and worker were active
  via their timers. Their published snapshot tracks the scheduled evidence, which predates G15.
- The 08:21 backup had 63 migrations. Applying migration 064 to an in-memory copy gave SQLite
  integrity `ok` and zero foreign-key violations. Both altered tables were empty on that copy.
  This established schema compatibility for the observed archive. A decrypt, full restore and
  post-G15 reconciliation of a newer archive remain to be evidenced. Follow the
  [restore runbook](restore-runbook.md) for report review and fencing, and the
  [December replacement-host record](../progress/backlog.yaml) for the verified revocation result.
- The live Plane heartbeat ledger showed successful HTTP 200 pings every ten minutes through
  11:52:32 UTC at the recheck. The collector's local “G17 OPEN” line is stale against the
  historical outage and recovery receipts. A fresh success confirms the Plane's HTTP receipt,
  while alert delivery is evidenced by the original G17 drill.
- The system notifier unit was absent. [#381](notifier.md) supplies the sidecar, service identity
  and read-only credential setup. A sink may accept a message immediately before a crash
  interrupts local state persistence. Normal restart deduplication follows a persisted send record.

### Repeat the host checks

Resolve the Plane checkout from the service working directory, then compare its clean HEAD,
process start and migration ledger to the reviewed release. On the owner terminal, check the
currently loaded rules and effective sudo privileges as well as the unit and timer state.

```sh
systemctl --user show agent-plane-operator -p WorkingDirectory,ExecMainStartTimestamp,NRestarts
systemctl show aos-agent-net -p UnitFileState,ActiveState,SubState
sudo nft list table inet aos_agent_net
sudo -l -U ubuntu
systemctl --user list-timers aos-backup.timer aos-backup-evidence.timer
```

Compare the local database digest with the manifest and check SQLite integrity in read-only
mode. Use the existing `aos-oci-ops` evidence and the instance-principal HeadObject for the
corresponding key. Check the current Plane ledger using a read-only connection.

```sql
SELECT count(*), max(name) FROM schema_migrations;
SELECT at, kind, ok, http_status FROM autopilot_heartbeats ORDER BY id DESC LIMIT 6;
```

## Acceptance baseline

The #404 command record measures offline install 1m07s, typecheck 6m14s, lint 1m44s,
test 44m09s and the documentation check under one second. Acceptance took 53m26s end to end.
A later idle-side host sample showed one online CPU, about 5.8 GiB RAM and nonzero swap use.
The sample cannot attribute the original latency. Retain the complete native test suite and
current limits while collecting comparable per-package, subprocess and cgroup timings and
warm-store versus primed cold-workspace runs. Use a disposable host before scheduling any
representative load on OCI.

## Before the next owner-approved window

1. Confirm the expected running revision, active isolation rules, effective sudo rights,
   close timer and empty agent slice. Verify a current billing attestation and approve the
   item and window budget.
2. Verify that the latest backup is recent enough for the intended recovery point. Compare
   its local manifest and schema, its encrypted off-host object and the existing reporting
   channel. Check heartbeat freshness and confirm the owner can reach the report and inbox.
3. Review unresolved effects, the latest acceptance outcome and the remaining deadline margin.
   During maintenance keep windows closed, retain a tested rollback route, and verify the
   running controls after the rollback deadline before allowing a new launch.
