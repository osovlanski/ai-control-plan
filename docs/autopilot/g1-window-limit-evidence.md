# G1 window limit: isolated evidence

Plan row (`docs/agentic-os-auto-copilot-plan.md` §G): *G1: 3 autopilot items from an **empty** task queue in one window; a 4th eligible. Pass: 3 launched serially, 4th refused "window count".* The plan also says every §G experiment runs on the host, with the fake assistant first. This document records the fake-assistant run in an isolated test rig. It is not a host drive.

Produced 2026-12-09 on a cloud container from `main` at `5081995`. Nothing touched a host, a real provider, a production window, GitHub or a secret.

## Verdict

**Isolated test evidence: PASS.** Three items ran serially from an empty queue in one window, and each was charged once, at its launch. The fourth eligible item was refused with `window count: 3 of 3 items already charged`, and nothing for it was reserved, created, claimed or charged.

**Live evidence: none.** The proof matrix defines PASS as observed on the OCI host, so this run supports **TEST ONLY** for G1, not PASS. Live G1 needs four night-eligible `oci-loop` items in the backlog and one real window. After PR #406 the backlog has none, so that is also G16's blocker.

## How to re-run

```
pnpm --filter @agent-plane/api exec vitest run test/autopilot-window-limit.test.ts
```

or `cd apps/api && npx vitest run test/autopilot-window-limit.test.ts`. Two tests, about 5 s. On a fresh container, `setfacl` must exist (`apt-get install acl`), as for every `agentUser` rig.

## Rig

- A temporary plane from `test/helpers/composer-cockpit.ts` (`bootRig`), with SQLite in a temp directory and an injected clock starting `2030-01-01T23:00Z`.
- The `fake` provider as `fake-claude` with `agentUser: true`, the `oci-heavy` pool at capacity 1, `composer.requireRevision: true`, and an open host gate.
- A fake GitHub whose refs and commits live in a local bare repository. It records every commit create, ref create and PR create.
- A local acceptance executor (`offline: false`, test only).
- The real dispatcher, autopilot service, scheduler, acceptance runner and publisher.
- Backlog on origin `main`: four independent items (`item-a` to `item-d`), all `lane: oci-loop`, `night: true`, `depends_on: []`. Nothing except the window count stops the fourth one.
- One window, `maxItems: 3` (the `autopilot.itemsPerWindow` default), a current billing attestation, and the autopilot `running`.

## Test 1: the plan row, through selection

`launches three items serially from an empty queue, charges each once at its launch, and refuses the fourth at selection with nothing reserved`

| Step | Observed (asserted) |
|---|---|
| Start | 0 tasks, 0 attempts, 0 runs, 0 charges, 0 live claims, 0 ref creates |
| Items a, b, c (launches at T0, T0+20m, T0+40m) | Each one: the dispatcher selects it and creates the reservation (`201`), the task launches once, the run is settled, acceptance passes, a draft PR opens and the attempt is `published`. The loop's own re-tick after each publication selects the next item. No person creates a task. |
| Between items | 0 live claims. Charges, sessions and runs each equal the number of items launched. At most one non-final attempt: the next item, `admitted` but not yet launched or charged. |
| Charges | Three rows in `autopilot_window_charges`, all for this window, one per attempt. Each `charged_at` equals that attempt's single session `admitted_at`, which is the launch instant. |
| PRs | `os/item-a`, `os/item-b`, `os/item-c` |
| 4th item at T0+60m and T0+65m | `{ action: "idle", reason: "window count: 3 of 3 items already charged" }` both times |
| Leak check | The whole ledger is unchanged across the refusal: tasks, attempts, non-final attempts, runs, sessions, charges, claims, live claims, pool state, GitHub commit and ref creates, PRs and agent profiles. `os/item-d` does not exist on origin, and `item-d` has no attempts. |
| Next window | `item-d` is selected, launched and charged once, in the new window, at its launch. The first window still has 3 charges. |

## Test 2: the launch check, for an attempt that skipped selection

`an attempt that bypassed selection is refused at the launch check before any provider start, charged nothing, holds no claim, and is charged once in the next window`

Serial selection never admits a fourth attempt into a full window. The second guard, `launchCheck` step 6 in `autopilot.ts`, is defence in depth. This test reaches it by making the dispatcher's own calls (`reserve`, `reservationOwned`, `admit`) for `item-d` after three items are charged, skipping only the dispatcher's count check.

| Step | Observed (asserted) |
|---|---|
| Scheduler sweep | The dispatch claims the pool and routes. The provider-entry check then refuses: one `autopilot.parked` event, `reason: window_closed`, `detail: window count: 3 of 3 items already charged`, `park: time`, `notBefore` = the next window's `opensAt` |
| Provider | 0 runs, 0 sessions, no charge for the attempt. The attempt stays `admitted` with reason `window_closed`, because it never launched. |
| Resources | 0 live claims. Pool `claimedUnits: 0`, `availableUnits: 1`, and the task is in `notReadyTaskIds` (a time wait), not `waitingTaskIds`. Except for the claim history rows, the ledger matches the state before the sweep. |
| Same window, 30 min later | The sweep launches nothing, and the first window still has 3 charges |
| Next window opens | The task launches and completes. There is one charge, in the next window, at the launch instant, and one session in that window. The first window still has 3 charges. |

## Sensitivity

Both tests were run against two mutations, and both mutations were reverted before commit:

- Dispatcher `w.charged >= w.maxItems` changed to `>`: both tests fail.
- `launchCheck` `count >= window.max_items` changed to `>`: test 2 fails and test 1 passes, as expected, because test 1's fourth item is stopped at selection.

Three consecutive runs of the file passed.

## Findings

- `apps/api/test/autopilot-core.test.ts` has a test titled "window_closed: less than minSliceMs left, and a window whose count is used". It only covers the `minSliceMs` case and never fills the count. Until this file, no test exercised the launch-check count refusal. The title should be narrowed or the case added; this PR does neither, to stay off that file.
- In this rig, `git push` to the local bare repository prints `fatal: expected 'acknowledgments', received 'packfile'` and then `push negotiation failed; proceeding anyway`. The push succeeds and the tests pass. It looks like a client and server quirk on the same machine. It is not investigated here.

## What this does not prove

- It is not a host run. Nothing here proves the real dispatcher timer, systemd scopes, the real host gate or a real provider within a window. Those are G16 and the host half of G1.
- "Launched serially" is proved for the fake provider, where runs settle in milliseconds. A real provider's long sessions are serialised by the same single non-final attempt rule (`reserve` refuses while an attempt is open), and test 1 asserts that rule between items, but no long overlap was exercised.
