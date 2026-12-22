# Workspace admission during maintenance

**Proposed design, 21 December 2026. Production remains on hold.**
This review covers Plane `879b6e7` and the first transition from `e96dd98`.
It does not authorize a freeze, outage, database change, restore or provider call.
The first-upgrade procedure it asks for is [first-upgrade-procedure.md](first-upgrade-procedure.md).

## Decision

Use one durable admission state per workspace, checked inside work transactions.
Use a separate operator-controlled handover for the first upgrade. The old
process cannot honor a flag introduced by its replacement. If the operator
cannot account for all writers and prevent automatic restarts, **stop here**.

The Round 3 handoff reported that ordinary and narrow MCP creates both
committed after an idle check with Autopilot stopped and scheduling disabled.
The disposable trigger fenced only task inserts. It cannot stop an existing
task from starting or a reserved publication from reaching GitHub. Never
install that experimental trigger on Personal.

The observed unstarted task has an authenticated Private Web receipt. It
does not establish who submitted it. Preserve the task and the other unstarted
items. Review their IDs and state with the owner before reopening. A count
alone cannot detect substitution.

## First upgrade requires exclusive control outside the Plane

Treat this as a separately reviewed downtime procedure. The operator must
prove each condition on disposable hosts before requesting permission.
These are requirements for a future tool, not commands to run now.

1. Inventory local callers, remote ingress, persistent connections, queued
   retries, service managers, other user sessions, scopes, scheduled jobs,
   importers, backup tools and direct database, filesystem and Git writers.
   Require operator visibility over every relevant identity. The 205 processes
   with incomplete descriptor visibility in Round 3 leave this unresolved.
2. Establish a persistent external hold on ingress, writers, activation and
   restart paths, including after a host reboot. Prevent client replay and
   account for existing connections. Removing a proxy leaves local callers.
   Drain automation only with explicit authority. Do not substitute stop-now,
   which can cancel an attempt (`modules/autopilot.ts:229`).
3. **Do not claim an online freeze on the old release.** Work can still
   commit until the old process exits. A pre-stop check is advisory.
   If policy requires a guaranteed no-launch interval before process exit,
   require a separately proven external execution barrier too. Without that
   proof this transition is unavailable. Never infer idle from a stopped PID.
4. With separate stop authority, require proof of listener, process, cgroup,
   provider and writer absence. Keep external controls in force. Acquire the
   workspace process lock and database writer ownership, compare a fresh
   inventory with the reviewed one and check for unfinished operations.
   A late commit, unexpected scope or unknown outcome blocks the repair.
   Preserve evidence and resolve under separate authority. Do not erase it,
   cancel it, or restart the ordinary service to recover automatically.
5. Under exclusive custody, verify backups and integrity. Initialize an
   uninitialized workspace explicitly in a closed state with an audited
   generation, then seal only if the idle checks below hold. An older
   database with no admission state must never default to open. There must
   be no gap in external custody between the offline helper and service boot.
6. Prove both replacement and rollback can boot held before using either.
   Until both understand the durable state, restrict them to a qualified
   maintenance boot under the external hold. Older unguarded binaries
   cannot resume ordinary service while relying on a database flag.
   Test failed startup, host restart, rollback and interrupted restoration.
   A database restore can rewind generations. Require an external restore
   interlock and a fresh workspace epoch before serving again.

**Preferred bootstrap experiment.** On a disposable copy, have an independent
supervisor start a maintenance-only target with ordinary activation disabled.
Give only the offline verifier access to the copied workspace and its database
sidecars. Exclude ordinary services, users, timers and remote clients from
that environment. Challenge it with an uncooperative writer and an attempted
automatic restart. Then transfer control to the held candidate, retaining
the external restrictions until a deliberate release. This proves only
offline custody. Test the live-to-offline boundary separately on the
baseline. If it cannot guarantee the required stop semantics, refuse the
transition. A replacement startup flag cannot close that earlier race.

The first step that can prove stable offline inventory is step 4. It is
not a way to guarantee a quiet interval before stop. If exclusive custody
cannot be demonstrated, a bootstrap design remains an open blocker.

## Proposed lifecycle for upgraded releases

Persist workspace identity, epoch, monotonic generation, phase, prior state,
operation ID, owner identity, reason and timestamp. Update the singleton
and append an audit record in one immediate SQLite transaction. Match the
expected workspace, epoch, generation and phase. Bind an idempotency key
to the exact action and request. Reject a different request with the same
key. No automatic expiry or implicit reopen. Keep maintenance boot as a
separate restriction that can only reduce permission.

| Transition | Required behavior |
| --- | --- |
| Open → closing | Commit a new generation before acknowledging the request. Refuse new admits, retries, launches and external effects. Report closing until previously issued permissions have been resolved. |
| Closing → closed | Require all workers to observe the hold and all outstanding launch permissions to settle or be positively revoked. No permission may still cross an external boundary after closed acknowledgement. Existing work may settle under explicit drain authority. |
| Closed → sealed | Keep workers latched. Compare the reviewed inventory, authorized exceptions and generation with current state in one writer transaction. Refuse on drift. Keep the seal over shutdown and restart. |
| Sealed → closed | Require reviewed offline results, backup evidence, current generation and compatible held startup. Run health and reconciliation checks under the hold. |
| Closed → open | Require explicit owner action, a fresh generation check, a previously open workspace, compatible ordinary startup and review of retries, queues and timer catch-up. Keep Autopilot restoration separate. |

If the workspace was already closed, preserve that state. Authorize
transitions through a dedicated local operator capability with workspace
binding. Deny Web, MCP and ordinary task credentials the ability to reopen.
Provide authenticated read-only status and a non-mutating readiness check.
Return a stable refusal code for blocked writes, without automatic client
retries. A committed task receipt may be read, never executed again.
An operation with stale input must be resubmitted deliberately after review.

At restart, read the durable state before constructing side-effecting
services. Missing, malformed or conflicting control state permits only
diagnostics. Keep ordinary recovery, dispatch and probes held. Never run
normal startup to discover whether the workspace was sealed.

## Enforcement map

Paths below are relative to `apps/api/src` at the reviewed revision.

| Boundary | Code to cover | Required check |
| --- | --- | --- |
| Requests and task inserts | `server.ts:1026–1083`, `modules/tasks.ts:65–95` | Early refusal plus a transaction check for API, Web, CLI, MCP, subtasks, ideas and follow-ups. Couple task and receipt. Include already-authenticated requests. |
| Scheduled work | `modules/schedules.ts:403–467,603–611`, `modules/scheduler.ts:977,994,1247,1315,1718,2211` | Guard firing, promotion, waits, resources, candidate grants, retries and launch. Block background callbacks queued before close. |
| Autopilot | `server.ts:872–899`, `modules/autopilot.ts:393,487`, `modules/autopilot-dispatcher.ts:312,439,499,549–601` | Block manual actions and automatic selection, reservations, ref creation and admission. Recheck after asynchronous operations. |
| Provider entry | `modules/attempts.ts:451,1310`, `modules/harness/session-store.ts:366`, `modules/orchestrator.ts:1098,1282` | Cover both Harness and legacy starts. Bind the permission to the exact attempt and generation inside the entry transaction. Track it until spawn or refusal is settled. |
| Continuations | `server.ts:1773,1819`, `modules/orchestrator.ts:2077`, `modules/harness/recovery.ts:101–162` | Include resume, handoff, input redelivery, approval delivery, lease recovery and delayed callbacks. Distinguish evidence-only completion from a new execution. |
| Non-provider effects | `modules/acceptance-run.ts:603,753,782`, `modules/publications.ts:521,588` | Track acceptance processes, writes, pushes and outbound publication separately. A provider-only guard misses them. |
| Startup and shutdown | `index.ts:17–48,66–86,133–145`, `server.ts:378,925,2349–2363`, `plane-lock.ts:31–43` | Check before constructor-time schedule writes, cleanup, recovery, background jobs and listeners. The existing lock is a different SQLite file. It excludes another cooperating Plane, not independent writers. |

Every writer carries its original generation through awaits. Check it again
inside the transaction that commits the action. On snapshot or lock conflict
retry the transaction only with the original authority. Never refresh an old
request into the newly open generation. A database commit cannot atomically
spawn a process or make a network call. Record outstanding permissions
durably before the asynchronous boundary, latch new issuance, and wait for
positive completion or revocation. Unknown remote outcomes remain blockers.
No SQLite transaction should be held across network or process waits.

## Idle proof and restoration

The seal checks for zero active or reserved runs, attempts, leases, claims,
dispatches, input deliveries, approval deliveries, enabled or queued schedules,
waits, recovery, restores, publication and outstanding permissions. Include
the IDs and states of all unstarted work. Pair the database check with
external scope and writer evidence under continuous exclusive custody.
Only the separately authorized two historical pending approvals may be
excepted for offline repair. Bind the exception to exact task, session and
approval IDs and cancellation evidence. It grants no approval or execution
authority. Require zero pending after repair and an independent audit.

On restart keep catch-up and client retries held. Compare epoch, generation,
queues, task inventory and schedule state with the pre-stop record. Verify
the close schedule and timer independently before restoring Autopilot.
Reopening admission never implies permission to enable providers, resume
Autopilot, execute unstarted tasks or run the live DIY trial.

## Evidence required before proceeding

A Cloud scratch model using two independent WAL readers reproduced stale
snapshots after closure. Retrying with the original generation rejected both
writes, including one after reopening. A stale reopen failed after reconnect.
A third unguarded writer succeeded as soon as the SQLite write lock was
released. This model did not exercise the service or prove host exclusion.

1. **State and audit PR.** Test concurrent close, wrong workspace, stale
   generation, duplicate operation, malformed state, crash and restore.
   Do not expose a successful freeze acknowledgement in this increment.
2. **Enforcement PRs.** Use deterministic barriers before commit, after
   reservation, before spawn, during recovery and during publication.
   Race actual authenticated requests and workers on independent connections.
   Require either a recorded pre-close action or a refusal without partial
   effects. Prove no new external action after closed acknowledgement.
3. **Transition and recovery PR.** Rehearse against the original binary,
   including an independent short-lived writer, a surviving connection,
   automatic restart and a late submission. Require refusal of the seal
   on any unexpected change. Exercise both release pairs and stale reopen.
4. **Owner decision.** Review the external control mechanism and evidence.
   No production transition until the first-upgrade gap is closed, operator
   authority is explicit and both rollback and forward holds are verified.
