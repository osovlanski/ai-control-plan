# Combined offline acceptance · Phase A

## Decision after #550 · 19 December 2026

**GO to request separate approval for one private Phase B canary.** The decision covers the offline paths below. No live run is authorized. Production readiness stays with Claude. Public Gateway V1.1, public mutations and public SSE expansion remain **NO-GO**.

The full review used Plane `db7ef384b2dabfc0877d887f9c594efb378eb7a6` (#549) and read-only Cockpit `14aede52acf2241b7027edcb10baf087d686e657`. When #550 merged, the focused recheck used Plane `4c7aa8be0e9d95667d57fb8eaa508ccb30a36365` with the new test at `f01b31475b788661365d16d563f4ae82b8d708ae`. Hosted jobs cover merged code only. See the [original matrix](#acceptance-matrix) for test names and the [DIY evidence](phase-a-diy-acceptance.md) for the package boundary. This decision supersedes both earlier NO-GO recommendations for private acceptance.

| Risk | Offline scenario | Verdict | What was observed |
| --- | --- | --- | --- |
| P0 | A · Mission lifecycle | PASS | Two journey checks covered Web, CLI, approval, quota handoff and output scanning. Private readback and continuation passed. Demo A passed on replay after a browser timeout described below. |
| P0 | B · Evidence and shadow selection | PASS | Six signed rehearsal tests and 16 Operator shadow tests passed. Demo B passed 5/5 including the actual fake request. No selection, effort or cost flag promoted. |
| P0 | C · Quota, scheduling and charges | PASS | Quota scheduler 25, Gemini pilot 12, Autopilot window limit 2. Demo A.5 passed dependency and recurring dispatch. These exercise synthetic limits. |
| P0 | D/G · Approval authority | PASS | Approval link and private auth 9/9. The new test sent A's valid request ID to B, received 409 and found two undecided rows. Approving A completed only A. B remained in AWAITING_APPROVAL until its own answer. |
| P0 | E/G · Persistence and isolation | PASS | Both histories matched after closing and reopening the server and SQLite with boot reconciliation. One run and terminal event per mission. Process interruption is covered separately by 12 crash cases and 58 recovery checks. G15/G17/G18 unchanged. |
| P1 | F/G · Private Apps and installed agent | PASS | Four matching schemas, one pinned Registry 1.1 card, six Cockpit tests. Frozen-clock private DIY 4/4 including re-enable, denied write, missing pin and the real local plan rendered after reload. #547 closes the ordering failure for new observations. Older tied rows need a successful refresh. |
| P0 | G · Public mutation denied | PASS | Six Plane public-auth tests and 18 Gateway package tests passed on Linux. Authenticated public task creation with valid CSRF and the Gateway task-start route each returned 404 in their respective fixtures. |
| P2 | A/G · Mobile Web | PASS | 19 Chromium checks across chat, composer, Apps, schedules, polling and PWA. Speech was simulated. |
| — | Live providers, physical phone, external delivery, hosted recovery and Codex installed-agent execution | NOT APPLICABLE | Outside Phase A. DIY used a fake assistant with the supported Claude Code profile and local stdio. |

### Gate evidence and remaining risks

- **P0 Linux gap closed on #549.** [Deterministic tests](https://github.com/osovlanski/ai-control-plan/actions/runs/50504428480/job/155834675975) passed 5,022 with 87 skipped. [Integration](https://github.com/osovlanski/ai-control-plan/actions/runs/50504428480/job/155834675728) passed the offline native Codex check, 488 forced Harness cases and 58 recovery cases. Counts overlap. [Static checks](https://github.com/osovlanski/ai-control-plan/actions/runs/50504428480/job/155834675934) passed. [Scratch readiness](https://github.com/osovlanski/ai-control-plan/actions/runs/50504428446/job/155834675933) passed 10/10 in sections 1, 2 and 4 and shut down cleanly.
- **P1 teardown.** [Before #549](https://github.com/osovlanski/ai-control-plan/actions/runs/50484671892/job/155774030795) nine closed-database messages occurred despite a green job. The #549 test log had zero matches for `The database connection is not open` or `Unhandled Errors`. This verifies the observed test cleanup issue. It cannot rule out every timer race or establish production shutdown safety.
- **Local deterministic gate · FAIL with the new test.** API 3,196 passed on #549 and 3,199 on #550, each with 86 skipped. On both revisions only the same six public-auth cases failed during setup (missing `setfacl`, Unix socket EPERM). They passed on hosted Linux. The new test passed in both runs and alongside the 70 cleanup cases. Baseline focused checks passed 42/42. Build, typecheck and lint passed.
- **#550 recheck.** Build, typecheck, lint, 74 focused API checks including local shadow behavior, private auth and approval 9/9, and frozen-clock DIY 4/4 passed. The isolation and browser fixtures had `AOS_LOCAL_TASK_SHADOW` unset. [Integration](https://github.com/osovlanski/ai-control-plan/actions/runs/50505276453/job/155837316064) passed the native, forced Harness and recovery suites again. [Scratch readiness](https://github.com/osovlanski/ai-control-plan/actions/runs/50505276511/job/155837316388) repeated 10/10. [Linux tests](https://github.com/osovlanski/ai-control-plan/actions/runs/50505276453/job/155837315968) passed 5,025 including all six public-auth cases. There were 87 skips. Zero closed-database messages or unhandled errors.
- **P2 browser timing, open.** On #549 the first Demo A run failed at `demo-a.spec.ts:201`. The kernel had reached COMPLETED. The selected task inspector did not report Completed within 8 s. An unchanged rerun and two more serial repeats passed. The cause remains unknown. Preserve the timeout and collect the failing browser trace if it recurs. Earlier port and load-sensitive failures also remain watch items.

### Replay and next step

Use the isolated host and browser versions below, a temporary HOME, no provider credentials, and locked dependencies. Use #549 for the 42-test baseline. To replay the local gate there, copy just `apps/api/test/mission-isolation.test.ts` from the test commit into a clean #549 worktree. For #550 use the test commit and append `test/local-task-shadow.test.ts` to the second command. Run the [browser commands](#replay-and-proposed-ci-subset) sequentially after build. For the two probes at the end of this file, substitute the sibling name `cockpit` for `review`. Use the [DIY setup](phase-a-diy-acceptance.md#reproduce) before the final command.

```sh
pnpm --filter @agent-plane/api exec vitest run test/legacy-approval-idempotency.test.ts test/harness/characterization-harness.test.ts test/harness/approval-service.test.ts test/signed-rehearsal.test.ts test/registry-federation.test.ts test/provider-lab-comparison.test.ts
pnpm --filter @agent-plane/api exec vitest run test/mission-isolation.test.ts test/autopilot-core.test.ts test/qcq-04b-direct.test.ts test/decision-typesafe.test.ts
pnpm --filter @agent-plane/web exec playwright test --project=demo-a --repeat-each=2 --workers=1
AOS_COCKPIT_ROOT="$(cd ../cockpit && pwd -P)" pnpm --filter @agent-plane/web exec playwright test --config e2e/diy.config.ts --repeat-each=2
```

**Minimal CI addition.** The deterministic gate discovers the new test. The next independent PR should add the nine approval and private-auth cases to Web evidence. Run the DIY job separately with trusted, pre-staged pinned sources and no credentials. Coordinate workflow edits first. #550 changed server intake and Provider Lab. It shares task creation with this test and has no file overlap. Cockpit had no open PR at review. No workflow or runtime change here.

**Proposed Phase B boundary.** First obtain owner approval for the exact revision, provider, spend ceiling and deadline, plus Claude's operational clearance. Use one synthetic shelf plan on a private workspace with verified pins, grants and quota. Allow only the read-only planning call. Stop on missing evidence, unexpected tool or model, timeout or quota error. No retry, fallback, publication or external notification. Require one run, the actual model receipt and the same result after reload.

## Original slice 1 · #544

**Historical verdict · 19 December 2026 · NO-GO for live integration.** The offline mission path is the subject of this slice. The remaining gaps include a real DIY result moving through a Plane-created profile into Missions and the unavailable Linux checks. No production conclusion follows. Public Gateway V1.1 remains NO-GO.

The [second slice](phase-a-diy-acceptance.md) updates the DIY and private Apps verdicts below and records a registry ordering failure.

## Inputs and boundaries

| Input | Revision and use |
| --- | --- |
| Plane baseline | `458b46a29aefe026733d68aeea2ab2a894866904` (origin/main, #541). Reviewed first-parent changes #499–541. |
| Approval integration | `ee65377a1fef71356c5f80befcf31c59136c223d` (real notifier, fake sink). |
| Selector repairs | `f6d05881bfd2cd82b1b64f791f8a0dd8583a0120` (shell picker and private preview), then `e89ba7ef44e0ea7100d05f372fae818fdf2af0f7` (Missions badge). Only browser tests differ from the baseline. |
| Cockpit | `14aede52acf2241b7027edcb10baf087d686e657` (#63, reviewed #60–63). Pinned source subset via GitHub, read-only. Used the lockfile with lifecycle scripts disabled. |

Linux x64, Node 24.24.0, pnpm 10.33.0, frozen lock, API 2.45. CI uses Node 22. Playwright 1.62.1 used local headless Chromium 158.0.8127.0 (`@sparticuz/chromium` 158.0.1) and FFmpeg 7.1.6 because the browser CDN was unavailable. Use the pinned browser in CI. Temporary homes, SQLite, local Git, fake provider and quota probes, fake OIDC, simulated transports and local sinks only. No account or production state inspected. No live provider access, remote publishing by fixtures, notification delivery, deployment or feature activation.

**Main advanced during verification.** Rechecked a second isolated worktree at `12788af0926a2841759c4a07d98901bbc33e1db2` (#542) with exactly the three test diffs applied. The staged tree matched Git's conflict-free integration tree `2eec6bd659ec5641c2acbbf1ae2ac4b7f01ddf0a`. All 27 focused API cases, 12 browser cases, both journey checks and the two probes below passed. The broad gate figures below apply to the original checkout. Only the focused checks were repeated on #542.

## Acceptance matrix

P0–P2 in this matrix indicate the impact of a failure. A PASS covers only the named observation. API names below resolve under `apps/api/test/*.test.ts`, Web names under `apps/web/e2e/*.spec.ts`. A row for fixtures does not clear a blocked end-to-end row.

| Risk | Scenario | Verdict | Evidence and boundary |
| --- | --- | --- | --- |
| P0 | D/G · Approval authority and delivery | PASS | Extended `approval-link`. Single Harness, prompt-on-escalation, fake-a, injected clock. Real Plane projects needs-you to a named tasks.read credential. One captured link after two polls with disk reload. The correct input with this credential receives 403. Following the link focuses the card and sends zero answers. One owner click completes, replay returns 409, one run.ended remains. A final poll clears the record. |
| P0 | A · Web, CLI, API and durable results | PASS | `demo-journey` covers Web route and composition preview, approval, verification, quota handoff, simulated publication, CLI idea to checkpoint and verdict, Web readback and fixture output scan. `remote-auth` compares the same completed mission in Web and the CLI after stream loss on phone and desktop. |
| P0 | C/E · Crashes and duplicate effects | PASS | `autopilot-crash-drill` (12). Child process interruption and second boot on the same store. Admitted work starts once. Interrupted running work holds without a second launch or charge. Local fake GitHub adopts landed creates or holds an uncertain publication. No claim about a surviving real provider. |
| P0 | E/G · Concurrent missions and persistence | PASS | Cold-read probe below. Two fake assistants, separate goals and runs. Each event belongs to the correct run and the full event list survives a server and DB reopen. `git` and `harness/checkpoint-session` also check worktree and checkpoint isolation. |
| P0 | B/C · Evidence integrity and charging | PASS | `signed-rehearsal`, `gemini-pilot`, `operator-ledger-choice`. Reject wrong key, changed grades, incomplete schedules, model substitution, claim substitution, reused response IDs and replay. Empty signature probe below. The recovered execution version stays separate from the requested selector. Synthetic evidence remains display-only. |
| P0 | G · Private authorization and data exposure | PASS | `remote-auth` API and Web, `registry-token-redaction`, `composer-mcp`, `approval-link`. Unauthenticated reads denied, CSRF enforced, non-owner refused. Checked fixture credentials in logs, storage, API reads and mission events, and goal text in the captured push, log and delivery record. This samples the named surfaces. |
| P0 | G · Public listener denies mutation | BLOCKED | The socket tests cannot establish their listeners on this host. No public route or grant changed. Loopback POC coverage cannot certify the public listener. |
| P1 | A/C · Scheduled dispatch and quota | PASS | `demo-a` and `demo-a5` drive time and quota waits, checkpoint resume, dependency wake and recurring occurrence. `scheduler`, `schedule-cap`, `schedule-queue` cover racing wakes, operator-day reset, restart counts and promoting the oldest queued item once. `autopilot-window-limit` charges each of three launches once and refuses the fourth. `harness/session-runner` queues excess concurrent starts. |
| P1 | A · Conversation continuity | PASS | `chat-send`, `chat-thread`, `conversations`. One create/start, safe preview on stale route or metered billing, follow-up as a peer in the thread, prior context reaches the prompt, same-assistant preference yields to exclusion or override. |
| P1 | B · Shadow and disabled features | PASS | Five `demo-b` cases inspect the actual fake request, hard filters and missing priors. `router-model`, `router`, `operator-plane-shadow`, `harness/session-runner` cover disabled selection, no implicit cost routing, approval-incompatible runtimes and unapplied effort. No shadow decision promoted. |
| P1 | C · Bounded failure and fallback | PASS | `harness/cutover`, `limit-hit-owner-task`, `quota-scheduler` cover eligible handoff and pinned waiting. `rehearsal`, `provider-lab-paced`, `gemini-pilot` cover competing reservations before transport, retained ambiguous charges, throttling stops, deadline cutoff and the 36-start synthetic 503 cap. Recovery consumes another claim. |
| P1 | D · Approval clock and invalid answers | PASS | `approval-wait-policy`, `harness/session-runner`, `harness/approval-service`, `legacy-approval-idempotency`, `autopilot-core`. Covered waits move the deadline only within the allowance. Expiry cancels, denial fails without fallback, identical live answers are idempotent and conflicting decisions fail. Autopilot window deadlines remain absolute. |
| P1 | E · Checkpoint recovery | PASS | `test:recovery-chaos` (58) covers resume offers, fencing, reused verification evidence, rollback and checkpoint replay. G15, G17 and G18 retain their [earlier verdicts](autopilot/stage4-proof-matrix.md). No infrastructure drill repeated. |
| P1 | F · Registry and composition | PASS | All four installed-manifest and Registry schema files match byte-for-byte. Real snapshot probe below. Core `composer/installed-agents` and API `installed-agents` cover context, both pins, missing pair, disabled asset, unsupported Codex and mandatory review. `registry-federation` rejects unknown majors and missing tokens. `composer-mcp` refuses a missing secret at selection or launch. |
| P1 | F · DIY local tools | PASS | Cockpit six tests across three files. All six tools through the in-memory dispatcher, including explicit save and status update. Separate stdio launches tested planning, save, disable/refusal and re-enable/list against a private temporary store. Agent-kit tests enforce mandatory and additive ask-first decisions. |
| P1 | F · Actual DIY output in a private mission | BLOCKED | `installed-agents` Web intercepts HTTP and supplies its own card. The stdio test constructs its own profile. Neither proves that a Plane-created profile launches the paired package and renders that result through private Web. |
| P1 | F/G · Apps grants | PASS | `registry-federation` checks registry.read for listing, commands.write for changes and refusal without the grant. Web `installed-agents` renders fixture empty, forbidden, enable/disable, pinned, unavailable-runtime and $48 plan states. Private owner-session Apps mutations against a real paired store remain in the blocked row above. |
| P2 | A/G · Private mobile and composer | PASS | `composer-pill`, `pwa`, `polling-budget`, `scheduled-missions`. Browser speech stubs and absent-mic path, static-only caching, sign-out/in, offline recovery and hidden-tab polling. Observed 79 reads/min with zero 429s. |
| — | Live model access, real speech, physical phone, hosted recovery, Codex installed-agent execution | NOT APPLICABLE | Outside this offline slice. DIY requires a supported paired runtime. |

## Gate results and attribution

| Check | Verdict | Observation |
| --- | --- | --- |
| Baseline deterministic suite | FAIL | API 3,177 passed, 86 skipped, seven failed. Six `public-remote-auth` socket setup failures and one loopback EADDRINUSE in `remote-auth`. The latter passed all 28 on rerun. Core 958, adapters 240 (one skipped), Web 358, notifier 63 and OIDC 4 passed. |
| After the notifier test | FAIL | Same API counts. The port collision cleared. A fake Autopilot dispatch hit the existing 5 s limit during parallel checks. All 30 dispatch cases passed on baseline and focused rerun. |
| Last deterministic run | FAIL | API 3,178 passed, 86 skipped, six failures confined to `public-remote-auth.test.ts` (228 other API files passed). Both private auth and Autopilot dispatch passed. No runtime, timeout or skip changes. |
| Packages beyond pnpm's first failure | BLOCKED | MCP 55 passed. CLI 122 passed and three timeouts under load (`explain`, `operator-reads`, `task-reads`), then 125/125 on its own. Gateway POC one passed and 17 failed during Unix socket or ACL setup. |
| Static checks | PASS | Typecheck, lint and build. A concurrent lint attempt examined transient Playwright trace JS in demo-out. Run lint before recording or after Playwright closes. Vite warned about bundle size. |
| Harness and recovery | PASS | Forced single mode 488/488, chaos 58/58. Existing suites overlap, so counts are not additive. |
| Native Codex debug prompt input | BLOCKED | Offline preflight exited 2. The nested sandbox could not create a NETLINK_ROUTE socket. No provider request. |
| Browser | PASS | Baseline 13/13 targeted cases. Demo A 1/1, A.5 1/1 and B 5/5. Extended approval, polling, PWA and private Web first returned 15/16. The failing preview and two journey blockers are detailed below. After repairs, approval plus private Web 9/9 and journey 2/2 including the output scan. |
| Scratch readiness | BLOCKED | Stock launcher failed before boot (tsx IPC pipe EPERM). With only the launch command changed in memory to `node --import tsx`, sections 1, 2 and 4 passed 10/10 with clean shutdown. Verified stamp, served JS, GET / 200 and anonymous health 401. No service, deployment or tailnet checks. |

## Prioritized risks and next work

- **P0 evidence gap, open.** Linux denies even a standalone Node Unix socket bind (EPERM) and lacks setfacl. Require a clean CI run on a compatible Linux runner for the socket and native checks. This is an unverified boundary, with no observed unauthorized write.
- **P1 integration gap, open.** Next independent PR should drive one offline shelf plan through an authenticated private session, pinned Registry pair, existing Composer, disposable supported profile and actual local stdio, then read the persisted card in Missions. Include one missing-pin refusal and a denied write without commands.write. Use a deterministic adapter, keep the package pinned and avoid real assistant CLIs. This requires a separate review of cross-repository fixtures. No new execution runtime.
- **P1 reliability risk, open.** Isolate the port allocation race and load-sensitive timeouts above. Baseline and repeated suite logs also show occasional closed-DB errors in `SessionStore.releaseLease` and `result`. Reproduce the owning teardown in isolation before changing lifecycle code. No duplicate runs demonstrated.
- **P2 harness defects, fixed here.** Journey scene 2 waited 120 s for a Missions-only menu in Shell view. After removing that click, scene 10 waited for an exact Missions label while the trace showed a count of three finished missions. Match the optional badge explicitly. The private CSRF test clicked the first button, which now opens options. Target Preview routing by name. Kept the existing timeouts and outcome assertions.

**Coordination.** At discovery, #542 (`codex/intake-ngram-lab`) covered Provider Lab classifier files and docs. It merged during execution. The subsequent open-PR search was empty. The unmerged Claude branches inspected touched CLI parity or daily readiness. No overlap with the three Web specs here. #535 affected the composer, #523 the badge, #517 the notification link, #521 approval timing and #534/#536/#539/#540 installed apps. Cockpit #60–63 were merged with no open Cockpit PR found. Changes to auth, shared harnesses, CI, contract pins, Operator flags and the OCI runbook stay outside this diff. Claude retains production readiness. Recheck branch ownership before another slice.

## Replay and proposed CI subset

Use a clean isolated worktree at `e89ba7e`, a temporary HOME, no provider environment and the locked dependencies. Provision Chromium and FFmpeg for Playwright before browser runs. Run sequentially. Add the first Playwright command below to Web evidence. It runs nine checks spanning approval delivery and private access. Keep the existing deterministic gate and run the heavier journey in a separate job with its own output directory. Today the Web evidence workflow includes the mocked Apps view and split-origin auth, but omits these nine cases. No CI workflow changed.

```bash
pnpm install --frozen-lockfile
pnpm typecheck && pnpm lint && pnpm build
pnpm --filter @agent-plane/web exec playwright test --project=chromium approval-link 'e2e/remote-auth.spec.ts'
pnpm --filter @agent-plane/web exec playwright test --project=demo-journey
pnpm --filter @agent-plane/web exec playwright test --project=chromium chat-send chat-thread composer-pill installed-agents scheduled-missions polling-budget pwa.spec.ts
for project in demo-a demo-a5 demo-b; do
  pnpm --filter @agent-plane/web exec playwright test --project="$project"
done
pnpm test
pnpm -r --no-bail --filter @agent-plane/cli --filter @agent-plane/mcp --filter @agent-plane/gateway-poc test
pnpm --filter @agent-plane/cli test
pnpm --filter @agent-plane/api exec vitest run test/remote-auth.test.ts test/autopilot-dispatch.test.ts
AGENT_PLANE_HARNESS_SINGLE_MODE=1 pnpm test:harness-on
pnpm test:recovery-chaos
pnpm test:native:codex
bash scripts/deploy-readiness.sh "$(git rev-parse HEAD)"
```

The #542 recheck used the following commands in the second worktree after applying the test diff.

```bash
pnpm --filter @agent-plane/api exec vitest run test/provider-lab-feasibility.test.ts test/installed-agents.test.ts test/gemini-pilot.test.ts test/signed-rehearsal.test.ts
pnpm --filter @agent-plane/web test:e2e approval-link 'e2e/remote-auth.spec.ts' chat-thread installed-agents
pnpm --filter @agent-plane/web exec playwright test --project=demo-journey
```

For the empty-signature probe, a temporary copy of `signed-rehearsal.test.ts` added `expect(() => ingest(Buffer.alloc(0))).toThrow(/Unverified/)` in the forged-grade test before any mutations. All six tests passed. For the launcher diagnostic only, run from the Plane root in Bash with a free scratch port.

```bash
sed -e 's/^repo=.*/repo="$PWD"/' -e 's/"\$tsx" src\/index.ts/node --import tsx src\/index.ts/' scripts/deploy-readiness.sh | bash -s -- "$(git rev-parse HEAD)"
```

<details>
<summary>Cross-repository snapshot and persistence probes</summary>

Use matching isolated directories named `check` (Plane) and `review` (Cockpit). Install the locked dependencies in the scratch copies. Only the selected Cockpit tests were run. The snapshot probe uses synthetic installed state and the reviewed package digest. It compares the actual serialized output to the Plane validator, independent of the browser fixture.

```bash
(cd review && npm ci --ignore-scripts && node --import tsx --test agentKit.test.ts diy.test.ts installedAgents.test.ts)
cd check
for f in contracts/{registry,installed-agent}/v1/*.schema.json; do
  cmp "$f" "../review/$f" || exit 1
done
cd apps/api
node --import tsx --input-type=module <<'JS'
import assert from "node:assert/strict";
import {mkdtempSync,mkdirSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {installedAgents} from "../../../review/installedAgents.ts";
import {buildSnapshot} from "../../../review/registryApi.ts";
import {digest} from "../../../review/agentCatalog.mjs";
import {validateSnapshot} from "./src/registry-contract.ts";
import {installedAppCards} from "./src/modules/installed-agents.ts";
const store=mkdtempSync(join(tmpdir(),"phase-a-"));
mkdirSync(join(store,"diy"));
writeFileSync(join(store,"diy/state.json"),JSON.stringify({digest,enabled:true,installedAt:"2026-12-18T10:00:00Z"}));
const snapshot=buildSnapshot(installedAgents(store).sources());
assert.equal(snapshot.schemaVersion,"1.1");
const result=validateSnapshot(JSON.parse(JSON.stringify(snapshot)));
assert.equal(result.ok,true,JSON.stringify(result.errors));
const assets=result.value.assets;
const cards=installedAppCards(assets,assets,["claude-code","codex"]);
console.log(cards);
assert.equal(cards.length,1);
assert.equal(cards[0].toolCount,6);
assert.equal(cards[0].pinned,true);
assert.deepEqual(cards[0].runtimes,["claude-code"]);
JS
```

Run the cold-read probe from the same `apps/api` directory. Both snippets use fresh temporary directories. Discard the scratch workspace after review.

```bash
node --import tsx --input-type=module <<'JS'
import assert from "node:assert/strict";
import {mkdtempSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {loadConfig} from "./src/config.ts";
import {openDb} from "./src/db/index.ts";
import {buildServer} from "./src/server.ts";
import {credentialPath,readCredential} from "./src/auth/credential-file.ts";
const home=mkdtempSync(join(tmpdir(),"phase-a-read-"));
const goals=["alpha fixture","beta fixture"], ids=[], evidence=[];
for (const cold of [false,true]) {
  const config=loadConfig({AGENT_PLANE_HOME:home,AGENT_PLANE_WORKSPACE:"offline"});
  config.assistants={a:{provider:"fake"},b:{provider:"fake"}};
  config.execution={harnessModes:{single:true}};
  const db=openDb(config.dbPath), s=buildServer({config,db});
  s.registry.init(); await s.registry.syncAll();
  const secret=readCredential(credentialPath(config.dir)).secrets.at(-1).secret;
  const api=async (path,payload)=>{
    const r=await s.app.inject({method:payload?"POST":"GET",url:"/api/tasks"+path,
      headers:{authorization:"Bearer "+secret},payload});
    assert.ok(r.statusCode<300,String(r.statusCode)); return r.json();
  };
  if(!cold) {
    for(const goal of goals) ids.push((await api("",{goal})).taskId);
    await Promise.all(ids.map((id,i)=>api("/"+id+"/start",{assistantId:["a","b"][i]})));
    await Promise.all(ids.map(id=>s.orchestrator.waitForSettled(id)));
  }
  for(const [i,id] of ids.entries()) {
    const task=await api("/"+id), events=await api("/"+id+"/events");
    assert.equal(task.state,"COMPLETED"); assert.equal(task.goal,goals[i]);
    assert.equal(task.runs.length,1); assert.equal(task.runs[0].assistant_id,["a","b"][i]);
    assert.equal(events.filter(e=>e.type==="run.ended").length,1);
    assert.ok(events.every(e=>e.run_id===task.runs[0].id));
    if(cold) assert.deepEqual(events,evidence[i]); else evidence.push(events);
  }
  await s.orchestrator.shutdown(); await s.app.close(); db.close();
}
console.log("Two completed missions, one run apiece, identical events after reopen");
JS
```

</details>
