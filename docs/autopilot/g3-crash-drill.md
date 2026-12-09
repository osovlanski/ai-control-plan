# G3 crash drill: `kill -9` in each attempt state, then restart

Plan row (`docs/agentic-os-auto-copilot-plan.md` §G): *`kill -9` the plane with an attempt in each of `reserving`, `admitted`, **`running`**, `accepting`, `publishing`, `publish_uncertain`; restart. Pass: each recovers per §C.2.1; no second provider start; charges and runtime rows unchanged; the `running` case: scope still bounded by `RuntimeMaxSec`, attempt reconciled.*

This is **isolated evidence**: a real plane process killed with SIGKILL and restarted on the same database, on a fake provider and a fake GitHub, in a temporary directory. **No live evidence**: nothing ran on the OCI host, no real provider, no real GitHub, no production window, no secret. Under the matrix's status words this is TEST ONLY, not PASS.

## Verdict

**Isolated drill: FAIL**, on one of the six states. Five states recover per §C.2.1 with no duplicate effect. In `running`, the restart is safe (no second provider start, charge unchanged, loop held) but the attempt is **not reconciled**: it stays `running` with no runtime row for the lost session.

- Code: complete (the drill, below). Re-runnable with `pnpm --filter @agent-plane/api exec vitest run test/autopilot-crash-drill.test.ts`, about 45 s.
- Isolated evidence: 12 of 12 drill tests pass, one of them an `it.fails` that reproduces finding F1. Gate results are in the PR.
- Live evidence: none. `RuntimeMaxSec` on the agent's scope, the host's exit evidence, and a provider process that outlives the plane can only be seen on the host.

Proposed matrix status for G3: **stays OPEN**, or TEST ONLY with the F1 caveat if itay prefers. It is not PASS: the `running` case fails "attempt reconciled" here, and the gate's `RuntimeMaxSec` clause is host-only.

## How the drill works

`apps/api/test/autopilot-crash-drill.test.ts` runs `apps/api/test/helpers/crash-drill-plane.ts` as a child process (`node --import tsx`), one process per plane life.

1. **Life 1** builds the plane with the real `buildServer` (through the composer rig, so the run is composed as the autopilot requires), runs the entry's boot order, opens a window, attests billing, starts the autopilot, and drives the dispatcher, scheduler and publication sweep. A hook freezes the process inside the state under test and prints `FROZEN <point>`.
2. The test sends **SIGKILL** to that process and checks that it died by signal. No `onClose`, `finally` or flush ran.
3. The database is read as the crash left it.
4. **Life 2** boots a new process on the same database, plane directory, clone, origin and fake GitHub, in the order of `apps/api/src/index.ts` (hold; `orchestrator.reconcileOnBoot`; `acceptance.reconcileOnBoot`; `scheduler.reconcileOnBoot`; release; `restore.reconcileIfPending`). It then drives until the attempt is final or holds for eight passes.
5. The test compares the database at the crash with the database after the restart, and counts effects in a ledger that both lives append to **before** each effect: provider start, create-ref sent and landed, PR create sent and landed, push sent and landed, acceptance exec, acceptance scope stop.

Fakes: the `fake` provider (its start is wrapped to write a work file, so the checkpoint is a real commit); a GitHub whose refs and commits are a bare repository and whose PRs are a JSON file, so both lives see the same GitHub; the real `git` CLI for pushes; an acceptance executor that runs the command as the test user. Left out of the boot order because there is no fake for them here: the plane lock, the host exit evidence, and the federation syncs.

Checked in every scenario: one attempt and one task for the item; exactly one create-ref that landed; at most one provider start across both lives, in the expected life; every charge row and runtime row at the crash is unchanged after the restart, and the attempt is charged at most once; at most one PR for the head; no acceptance run left `preparing` or `running`; no crashed run's snapshot on disk; no other attempt created while this one was non-final.

## Results by state

| State at the kill | What was in flight | After the restart | Duplicates |
|---|---|---|---|
| `reserving` | create-ref landed, the 201 lost | same commit sent again, GitHub answers 422, history shows our reservation, owned, admitted once, published | 0 (two create-ref sends, one landed) |
| `reserving` | create-ref sent, never landed | created once, admitted once, published | 0 |
| `admitted` | task waiting on `oci-heavy`, no provider started, no charge | launched once in life 2, charged once at launch, published | 0 |
| `running` | live session, provider started, charge written | Harness recovery: `lease_taken_over`, `resume_offered`; task `WAITING_INPUT`; **attempt still `running`**; no runtime row; loop held | 0 provider starts in life 2; charge unchanged |
| `accepting` (replay-safe) | acceptance command executing | run `crashed`; scopes `acc-<run>-0` and `-1` stopped; snapshot removed; crashed time counted once as `acceptance:<run>`; new run passed; published | 0 |
| `accepting` (not replay-safe) | same, command declared `replaySafe: false` | run `crashed`, attempt `blocked` with `interrupted: test -f drill-work.txt (not replay-safe)`; no re-exec; no publication | 0 |
| `publishing` | push in flight | branch re-read, push repeated under the lease, one PR created, published | 0 PRs extra (two push sends, both to the same SHA) |
| `publishing` | PR create landed, response lost | open create found, never re-sent, PR adopted by its marker | 0 |
| `publishing` | PR create sent, never landed | `publish_uncertain`, no second create, item-b not reserved | 0 |
| `publish_uncertain` | sweep's marker read; the lost create had landed | sweep adopts the PR by marker | 0 |
| `publish_uncertain` | the lost create had not landed | held with no create; after itay's `retry` resolve, one create, published; item-b reserved only after that | 0 (one create `unknown`, one `ok`) |

## Findings

**F1 (blocks G3, `running`): a crash restart leaves a `running` attempt unreconciled.** After a kill during a live session, Harness recovery takes the dead plane's lease and offers a resume (`recovery.decision: resume_offered`). The task goes to `WAITING_INPUT`, but its `runs` row stays `ACTIVE` with no `ended_at`, and the execution attempt stays `live`. `AutopilotService.reconcileOnBoot` calls `afterSettle`, which writes runtime only for settled sessions and returns at `liveSession(attempt)`. The result:

- the autopilot attempt stays `running`, though nothing runs;
- the lost session has no `autopilot_runtime` row, so its time is not counted against the attempt budget (§C.2.1 invariant 4);
- invariant 1 holds the loop until a person acts. That is safe, but the plan's rule for this case is the restore one (§C.5, `suspendLostSession`: `running` → `suspended`, runtime recorded, resumed in a later window and charged there), and plain crash recovery does not apply it.

What was not seen: on the host, the provider runs in an `aos-agent` scope that outlives the plane until `RuntimeMaxSec` or the close timer, and real exit evidence may make Harness recovery decide differently from `resume_offered`. The drill's fake provider dies with the plane. So F1 is proven for the code path the drill reaches. Whether the host takes the same path needs a host drive.

Suggested fix, for a separate slice (not in this PR): at boot, for an autopilot task whose session recovery offered a resume, settle the session's runtime and move the attempt `running` → `suspended` with a reason, as `suspendLostSession` does after a restore. The `it.fails` test then flips to a failure, which tells whoever fixes it to remove `.fails`.

**F2 (minor, not blocking): `reserving` after a lost 201 re-sends `POST /git/commits`.** The commit is identical (same SHA, fixed by the intent), so this is a harmless repeat, as §C.2.2 intends. Noted so a reader of a GitHub audit log is not surprised.

## Not covered

- `RuntimeMaxSec` and the close timer on a scope that survives the plane (host only; P0-A1 and P0-3 drives cover the mechanism, not under a G3 kill).
- `suspended`, `settled` and `accepted` are not in the gate's list and were not drilled. `settled` and `accepted` are driven by the same dispatcher paths the drill exercises.
- A kill during the restore reconciliation itself.
