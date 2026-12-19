# Phase A · DIY in private Missions

See the [combined decision](phase-a-integration-acceptance.md) for the latest offline verdict.

**Original #546 verdict · 19 December 2026 · NO-GO for live integration.** Public Gateway V1.1 remains NO-GO. This slice does not assess production readiness.

## Registry ordering follow-up · PASS offline

On `105bb4906b8f4b9ee37a0dc07b21ebd559820de4` (#546), removing the clock increments left the mission with zero MCP servers. Both toggle directions also returned the wrong digest after a database reopen, and a clock rollback broke membership refresh.

Migration 068 adds a per-source observation sequence. Existing rows retain their previous ordering until a successful observation. An old tie cannot be reconstructed from stored timestamps alone. The next successful store makes the observed digest current. The clock still supplies freshness and preview timestamps.

With the fix, the probe below returned both values true at 0 and 1 ms. The private browser run passed 4/4 with the clock frozen and `--repeat-each=2`, using the same Cockpit revision. Run `pnpm --filter @agent-plane/api exec vitest run test/registry-federation.test.ts` for the upgrade, restart, disabled-state, producer failure and preview checks. The original matrix and probe results below record the pre-fix baseline.

## Original #546 inputs

| Input | Revision and scope |
| --- | --- |
| Plane | `08ecf97155784f72ce1ff4c6f21a8627d2120533` (origin/main, #544). Test commit `43b760ae2362e2d625300e5210527670d4cb0c19`. API 2.45. |
| Cockpit | `14aede52acf2241b7027edcb10baf087d686e657` (#63). Read-only source subset verified by Git blob IDs, locked dependencies, lifecycle scripts off. The test checks the input file hashes and DIY package digest. |
| Host | Linux x64, Node 24.24.0, pnpm 10.33.0, Playwright 1.62.1. Local headless Chromium 158.0.8127.0 from `@sparticuz/chromium` 158.0.1. Use the pinned Playwright browser on CI. |

## Acceptance matrix

This updates F/G in [the first slice](phase-a-integration-acceptance.md). Each test starts with a new Git repository, SQLite state, private store and loopback listeners. The existing private Web rig supplies fake OIDC, TLS proxy, a controlled clock and a single fake assistant. Composer requires a revision and pins the two exact fixture digests, except for the explicit missing pin. The package and launcher are pinned independently of the registry response.

| Risk and scenario | Verdict | Evidence from `apps/web/e2e/diy.acceptance.ts` |
| --- | --- | --- |
| P0 · Private write grant | PASS | An authenticated owner with valid CSRF and registry read access but no `commands.write` got 403 on disable. Cockpit state remained enabled. |
| P0 · Missing server pin | PASS | Apps reported unpinned. An authorized local preview rejected the unlisted server and removed the skill for a missing requirement. The draft carried neither asset. No run started. |
| P1 · Apps and composition | PASS | Cockpit installed the reviewed digest and served a Registry 1.1 pair. Private Apps showed six local tools and Claude Code. Disable and enable round-tripped. A shelf mission through Web alias `shelf` produced one run with both IDs in its persisted AgentSpec and one provisioning verification. |
| P1 · Tool result and persistence | PASS | One real `diy.plan_project` stdio call. The response matched structured content. The message text survived in run events without the fake registry token. The profile was removed. Reloading the completed mission showed `Uses: DIY`, the shelf title, finished board and $48.00. |
| P1 · Repeated snapshot at identical time | FAIL | Enabled → disabled → enabled at one timestamp left Apps showing enabled and pinned while Composer excluded both assets. See the independent replay below. |
| Live execution and public access | NOT APPLICABLE | No model, remote service, external delivery, cloud drill, public listener or Codex installed runtime. |

**Boundary.** The fixture mounts Cockpit's install, registry and bundle routers on loopback. It does not boot the entire dashboard. The fake adapter chooses the read-only tool, uses the Claude launch projection from the real Plane-created profile, checks the command, arguments and environment before execution, and returns the tool text verbatim. No synthetic skill, marker, response card or HTTP interception. This tests the local handoff and rendering. It cannot establish live model behavior or SDK transport. The other five tools and ask-first logic retain their separate coverage.

## Reproduce

Use disposable sibling checkouts named `plane` and `cockpit` at the test and Cockpit commits above, a temporary `HOME`, no provider credentials, and preinstalled Chromium. Install dependencies in the disposable copies. Run from the Plane root.

```sh
pnpm install --frozen-lockfile
(cd ../cockpit && npm ci --ignore-scripts && node --import tsx --test agentKit.test.ts diy.test.ts installedAgents.test.ts)
pnpm --filter @agent-plane/api exec vitest run test/installed-agents.test.ts test/composer-mcp.test.ts test/registry-federation.test.ts test/remote-auth.test.ts
pnpm --filter @agent-plane/web test:e2e installed-agents 'e2e/remote-auth.spec.ts'
AOS_COCKPIT_ROOT="$(cd ../cockpit && pwd -P)" pnpm --filter @agent-plane/web exec playwright test --config e2e/diy.config.ts
```

**CI recommendation.** Keep the default single-repository suite. In a trusted job with the pinned Cockpit sources and dependencies already staged, build Web and run the final command. Missing sources or digest drift must fail the job. Never pass repository credentials to a PR test process.

## Verification and limits

| Gate | Verdict | Result |
| --- | --- | --- |
| Before edits | PASS | Cockpit 6/6, Plane API 53/53, existing private auth and installed-agent Chromium 9/9 on the pinned revisions. |
| New cross-repository gate | PASS | Both cases passed. An additional `--repeat-each=2` run passed 4/4 after rebuilding Web. Neither the fixture token nor a closed-database error appeared in the dedicated run logs. |
| Static | PASS | `pnpm typecheck`, `pnpm lint`, `pnpm build` on final test sources. Vite reported its existing chunk-size warning. |
| Deterministic suite | FAIL | `pnpm test` stopped at API with 3,182 passed, 86 skipped, eight failures and three uncaught timer errors. Core 958, adapters 240 (one skipped), notifier 63, OIDC 4, Web 358 passed. |
| Linux checks | BLOCKED | Six API failures in `public-remote-auth`. Missing `setfacl` and Unix socket EPERM reproduced the #544 host constraints. Offline `pnpm test:native:codex` preflight exited 2 on NETLINK_ROUTE denial. |
| Remaining packages | FAIL | CLI 125/125 and MCP 55/55 passed. Gateway POC 1/18 passed. Fifteen failures named ACL or socket errors, two were indirect assertion or wait failures. Recheck all on compatible Linux |
| Harness | PASS | 488 forced single-mode checks and 58 recovery checks passed. Coverage overlaps. |

**P1 · Suite reliability.** Both `autopilot-window-limit` cases exceeded 5 s during the broad run, which overlapped other verification. Both passed alone at unchanged limits. Vitest also attributed three closed-database timer errors to `qcq-04c-losers` (two) and `autopilot-window-limit` (one). The cancellation poll at `session-runner.ts:1242` called `SessionStore.get` after teardown. The separate `qcq-04c-losers` rerun passed 11/11. No API code or test changed, and the new Playwright configuration is outside Vitest discovery. These failures occurred in existing suites. The focused baseline did not measure their prior frequency. Keep teardown investigation separate.

**P0 · Evidence gap.** Require compatible Linux CI for this revision. [CI](https://github.com/osovlanski/ai-control-plan/actions/runs/50464295203) and [Web](https://github.com/osovlanski/ai-control-plan/actions/runs/50464295168) passed on #544's PR head. Those runs predate this test.

```sh
pnpm typecheck && pnpm lint && pnpm build
pnpm test
pnpm --filter @agent-plane/api exec vitest run test/autopilot-window-limit.test.ts
pnpm --filter @agent-plane/api exec vitest run test/qcq-04c-losers.test.ts
AGENT_PLANE_HARNESS_SINGLE_MODE=1 pnpm test:harness-on
pnpm test:recovery-chaos
pnpm test:native:codex
for pkg in cli mcp gateway-poc; do pnpm --filter "@agent-plane/$pkg" test; done
```

## Original P1 registry ordering reproducer

With the rig clock frozen across all three observations the first run had no MCP server. A separate composition preview reported `disabled_in_producer` for both pins. The harness now advances the injected clock by one second per toggle without sleeping. The smaller in-memory probe below isolates the failure from Playwright, provider behavior and Cockpit.

`RegistryFederation.store()` reuses the first snapshot row when its digest returns. At equal `observed_at`, `latest()` prefers the larger row ID of the intermediate snapshot. Asset metadata is updated in place, so Apps can show enabled while `refreshInstalled()` fails closed. No unauthorized launch observed. The frequency on a real clock is unknown.

```sh
cd apps/api
node --import tsx --input-type=module <<'JS'
import {readFileSync} from "node:fs";
import {join} from "node:path";
import {openDb} from "./src/db/index.ts";
import {RegistryFederation} from "./src/modules/registry-federation.ts";
import {computeSnapshotDigest,REGISTRY_CONTRACT_DIR} from "./src/registry-contract.ts";
const a = JSON.parse(readFileSync(join(REGISTRY_CONTRACT_DIR,"fixtures/valid/snapshot.json"),"utf8"));
const assets = a.assets.map(x=>({...x,enabled:false}));
const b = {...a,assets,snapshotDigest:computeSnapshotDigest(assets)};
for (const tick of [0,1]) {
  const db = openDb(":memory:");
  let t = Date.UTC(2026,11,19), current;
  const registry = new RegistryFederation(db,{enabled:true,maxCacheAgeHours:48},
    {snapshot:async()=>current},()=>new Date(t));
  for (current of [a,b,a]) { await registry.sync(); t+=tick; }
  const latest = registry.read().snapshotDigest;
  console.log({tick,latestIsA:latest===a.snapshotDigest,refresh:await registry.refreshInstalled(latest)});
  db.close();
}
JS
```

Observed `latestIsA=false, refresh=false` at 0 ms and both true at 1 ms. Expected both true in either case. Propose a separate API PR to order observations independently of digest insertion order. Cover ties in both directions, restart and unchanged preview/start pins. Preserve refusal on producer failure or disable.

**Ownership.** No open PR in either repo at discovery. Provider Lab #545 opened during verification and touches separate intake files. The installed-app and #544 branches do not share the new test files. This slice adds a dedicated Playwright configuration and test, with no changes to shared rigs, CI, production code, runtime flags or Cockpit. Coordinate the follow-up on `apps/api/src/modules/registry-federation.ts` and `apps/api/test/registry-federation.test.ts`. Claude retains OCI readiness.
