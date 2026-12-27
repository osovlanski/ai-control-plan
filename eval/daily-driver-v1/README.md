# Personal Daily Driver V1 acceptance

The report tracks whether the merged implementation, test fixtures, host rehearsal and
real usage satisfy their own acceptance criteria. Its December 9 baseline records:

| Record | Status and scope |
| --- | --- |
| Merged implementation | **PASS** for the public Phase 2C.1b read-only contract with projected mission data and session operations. Task writes, approvals, event history and SSE are held. |
| Synthetic acceptance | The runner records its own suite exits. The baseline also cites the six passing public read-only Chromium fixtures, G1/G3 isolated drills and the notifier loopback verification. |
| Disposable-host acceptance | **BLOCKED** pending the shared Linux rehearsal, including distinct service accounts, socket access withdrawal, TCP denial, ingress and IdP, rollback and measured load. |
| Production operational readiness | **FAIL** in the post-G15 review. Effective host isolation failed and the latest verified backup predates G15. The full-gate G15 result and G17/G18 remain **PASS**. |
| Owner-approved exclusions | None recorded. Proposed private V1 exclusions for G16, G19 and G26 remain decisions in the operations checklist. |
| Seven-day usage | **NOT RUN**. A read-only acceptance exercise or canary covers a narrower scope than the full trial. |

See the [Gateway readiness matrix](../../docs/security/public-web-gateway-readiness.md)
and the [operational readiness review](../../docs/autopilot/personal-daily-driver-v1-readiness.md).
The checked-in baseline refers to those recorded observations. Running the harness updates
only its synthetic suite and journey results.

## Since the baseline

The [2026-12-10 final release gate](../../docs/autopilot/personal-daily-driver-v1-readiness.md#final-release-gate-2026-12-10) was **GO** for seven days of restricted private V1 use: one directly launched item per explicitly authorized window. The [owner decisions from 2026-12-10](../../docs/autopilot/personal-daily-driver-v1-readiness.md#decided-2026-12-10) deferred G16 and G26, restricted G19 to that workflow, and kept multi-item windows off.
Public mutations and SSE remain held, and the #373 gateway remains local-only pending the V1.1 redesign. This restricted private trial is not the `public-daily-driver-v1` trial this report's schema describes.

## Reproduce the synthetic journeys

From the repository root, with the pinned Node/pnpm toolchain and dependencies installed:

```sh
corepack pnpm install --frozen-lockfile
node eval/daily-driver-v1/runner.mjs --output eval/daily-driver-v1/synthetic-report.json
node eval/daily-driver-v1/runner.mjs --validate eval/daily-driver-v1/synthetic-report.json
node --test eval/daily-driver-v1/runner.test.mjs
```

The runner executes existing suites serially and emits JSON to stdout. It first runs `corepack pnpm --filter @agent-plane/gateway-poc test:browser`, which builds the public-gateway web app and runs `apps/gateway-poc/test/browser.e2e.ts` in Chromium. If Playwright Chromium is not installed or cannot launch, that suite is `BLOCKED` with the install command; other started test failures are `FAIL`. A command that cannot start is `BLOCKED`. Deliberately excluded provider/cloud/live-host work is `SKIPPED`; evidence not attempted remains `NOT RUN`. `--output` also writes the report with mode 0600. The runner exits 1 for a synthetic failure and 2 for a blocked command or invalid generated report.

The generated `evidenceClasses.synthetic` summarizes the suites. Journey rows point to the exact test file(s) and intent. The gateway API test is one integrated fake-provider flow reused for mission creation, route preview, start/reconnect, approval, and CLI-style readback. The legacy prototype browser E2E independently exercises fake OIDC login, split-origin session cookies, CSRF denial, mission creation and deep linking, credentialed SSE, scoped-operation denial, and sign-out. It does not exercise mission routing/approval in the browser, actual browser disconnection/reconnect, production ingress, or mobile devices. Result/verification, recovery, notifications, and provider usage/failure inspection map to existing API/notifier test suites.

## Seven-day operational report

Copy `report-template.json` to a private location. Use schema version 2 for new records.
Keep version 1 reports with the validator from the revision that generated them. Validate
the format and evidence fields with:

```sh
node eval/daily-driver-v1/runner.mjs --validate /path/to/daily-driver-report.json
```

The [seven-day ADR](../../docs/adr/public-web-daily-driver-v1.md#seven-day-acceptance-plan)
sets the exercises and thresholds. At preflight, record the pinned release SHA and
the owner's explicit approval for the `public-daily-driver-v1` canary in
`trial.canaryApproval`. Record the approver, decision date, scope, rationale and a
reference. Use `ownerApprovedExclusions` to record any approved scope exclusion
with the same fields and the excluded gate or capability ID. Keep the original
evidence verdict on that gate. A skipped day requires a referenced decision in
the day record and cannot satisfy full trial acceptance.

For each day, capture the local date, observed values, task IDs, release SHA,
ingress uptime, infrastructure and provider costs, and redacted evidence
references. Keep credentials, transcripts, approval payloads and personal
messages out of the report. Use `PASS` when all of that day's thresholds are
met and evidence is linked, `FAIL` for an observed miss, `BLOCKED` for an
unmet prerequisite and `NOT RUN` until attempted. The validator checks
record structure and evidence presence. The operator reviews the observations
against the ADR, and the owner records the final go/no-go.

### Operator checklist and release blockers

- [ ] Carry forward [G15 full-gate evidence](../../docs/autopilot/g15-first-loop.md) and [G17/G18 evidence](../../docs/autopilot/stage4-proof-matrix.md). Keep the isolated G1/G3 results at their recorded scope.
- [ ] Attach owner-reviewed evidence for host isolation, deployed recovery behavior, a verified post-G15 encrypted backup and restore/reconciliation, and representative stock acceptance timing. Keep unattended windows closed until the owner approves their scope.
- [ ] Record the manual inbox and report plan or verify owner-approved notifier delivery and retry/restart behavior. Approve the origin before enabling Web deep links.
- [ ] Attach the [public read-only disposable-host receipts](../../docs/security/public-web-gateway-readiness.md#disposable-host-acceptance-for-read-only). Then review and accept the exact mutation routes and SSE separately before enabling either.
- [ ] Verify intended HTTPS origins on desktop and phone, ingress isolation, exact auth/CORS/CSRF, capacity and spend limits, rotation, monitoring, emergency disable and rollback. Obtain explicit full-canary approval before starting this trial.
- [ ] Complete the seven daily records. Day 7 requires at least ten real tasks, full CLI parity and approval accounting for the trial workflow, zero duplicate runs, zero unauthorized successes, zero secret leaks and a written owner go/no-go.

Until the approved scope supports them, keep the write, approval and stream exercises
blocked. Preserve the full ADR thresholds, including reconnect within 30 seconds,
revoked-stream closure within two seconds, ingress disable within two minutes and
99% observed owner-use availability.

## Evidence crosswalk

| Journey | Existing synthetic proof | What it does not prove |
| --- | --- | --- |
| Public read-only mission inspection | [#403 fixture results](https://github.com/osovlanski/ai-control-plan/pull/403) and [#413 reconciliation](https://github.com/osovlanski/ai-control-plan/pull/413) | Deployed isolation, real IdP, or write and stream acceptance |
| Create mission (legacy prototype) | `apps/gateway-poc/test/gateway.test.ts`; `apps/gateway-poc/test/browser.e2e.ts` | Production ingress or real identity-provider authentication |
| Preview/select route | Same gateway test and scoped route capability contract | Production route/capability inventory completeness |
| Execute/reconnect | Same gateway test reconnects the same task/run and verifies CLI-style readback | Real network transitions, proxy buffering, durable event cursor replay |
| Approval | Same gateway test performs explicit approval; API task-outcome coverage reads approval state | Real-user approval behavior at public ingress |
| Browser session and event access (legacy prototype) | `apps/gateway-poc/test/browser.e2e.ts` uses Chromium with fake OIDC and temporary local services | Deployed TLS, browser/CORS behavior on the public hostname, or phone-device compatibility |
| Result and verification | `apps/api/test/task-outcome.test.ts` | Actual production task quality |
| Interrupted recovery | `apps/api/test/restart-after-crash.test.ts` | A live host crash/recovery drill |
| Needs-you notification | `apps/notifier/test/notifier.test.ts` | A real installed systemd unit or external sink delivery |
| Provider cost/failures | `apps/api/test/provider-lab-status.test.ts`, `provider-lab-report.test.ts`, `usage-run-link.test.ts` | Live provider price, availability, or account entitlement |
| Autopilot acceptance internals | `apps/api/test/acceptance-run.test.ts` (existing P0-4 runner tests) | G15 operational evidence, which is linked separately |

The seven-day report follows the existing ADR, not the internal `acceptance_runs` tables or G15 criteria ledger. No schema migration, production behavior, shared Web component, notifier implementation/configuration, or CI workflow is changed here.
