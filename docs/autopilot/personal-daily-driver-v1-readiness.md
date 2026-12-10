# Personal Daily Driver V1 readiness

Evidence collected December 9, 2026, against main at `63c61c0`. **FAIL for unattended V1.**
The reference host has no active agent egress table and the Plane account retains passwordless
global sudo. The latest verified backup predates the successful G15 window.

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
- Still open: nothing from this thread's list; the trial GO call and the owner's scope sign-off sit with the reconcile thread.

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
