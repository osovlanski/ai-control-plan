# Personal Daily Driver V1 acceptance

This folder separates **synthetic product acceptance** from **real operational evidence**. The runner reuses tests maintained by the gateway, API, and notifier packages, including the merged gateway browser E2E suite. That suite starts temporary local services and a real Chromium browser, but uses fake OIDC plus temporary Plane, database, and repository fixtures. The harness never calls a real provider, accesses OCI, or deploys anything. A green synthetic run is necessary evidence about contracts and fake integrations; it does not clear deployment gates or start the seven-day trial.

## Reproduce the synthetic journeys

From the repository root, with the pinned Node/pnpm toolchain and dependencies installed:

```sh
corepack pnpm install --frozen-lockfile
node eval/daily-driver-v1/runner.mjs --output eval/daily-driver-v1/synthetic-report.json
node eval/daily-driver-v1/runner.mjs --validate eval/daily-driver-v1/synthetic-report.json
node --test eval/daily-driver-v1/runner.test.mjs
```

The runner executes existing suites serially and emits JSON to stdout. It first runs `corepack pnpm --filter @agent-plane/gateway-poc test:browser`, which builds the public-gateway web app and runs `apps/gateway-poc/test/browser.e2e.ts` in Chromium. If Playwright Chromium is not installed or cannot launch, that suite is `BLOCKED` with the install command; other started test failures are `FAIL`. A command that cannot start is `BLOCKED`. Deliberately excluded provider/cloud/live-host work is `SKIPPED`; evidence not attempted remains `NOT RUN`. `--output` also writes the report with mode 0600. The runner exits 1 for a synthetic failure and 2 for a blocked command or invalid generated report.

The generated `evidenceClasses.synthetic` summarizes the suites. Journey rows point to the exact test file(s) and intent. The gateway API test is one integrated fake-provider flow reused for mission creation, route preview, start/reconnect, approval, and CLI-style readback. The browser E2E independently exercises fake OIDC login, split-origin session cookies, CSRF denial, mission creation and deep linking, credentialed SSE, scoped-operation denial, and sign-out. It does not exercise mission routing/approval in the browser, actual browser disconnection/reconnect, production ingress, or mobile devices. Result/verification, recovery, notifications, and provider usage/failure inspection map to existing API/notifier test suites.

## Seven-day operational report

Copy `report-template.json` to a private working location before the trial. Fill one day at a time; retain task IDs and redacted evidence references, never secrets, provider transcripts, approval payloads, or personal message contents. Validate with:

```sh
node eval/daily-driver-v1/runner.mjs --validate /path/to/daily-driver-report.json
```

The template records the measurable exercises and thresholds from [`docs/adr/public-web-daily-driver-v1.md`](../../../docs/adr/public-web-daily-driver-v1.md#seven-day-acceptance-plan). For each day, enter the local date, observed values, evidence references (logs, screenshots, CLI readbacks, metrics), notes, and a status. `PASS` means every stated threshold for that day was met and linked evidence exists. `FAIL` means an observed threshold was missed. `BLOCKED` means an external prerequisite stopped the exercise. `SKIPPED` requires an explicit owner reason. `NOT RUN` is the initial state and cannot be treated as a pass. The final `ownerGoNoGo` is a human decision, never inferred by the runner.

### Operator checklist and release blockers

- [ ] G15 has fresh owner-reviewed operational evidence: an uninterrupted approved window from opening through draft PR publication, using the approved isolated acceptance path. The backlog currently says this final evidence is pending.
- [ ] G17 and G18 operational evidence remains linked from the Stage 4 backlog/runbook; this harness does not rerun either drill.
- [ ] Security review covers public ingress isolation, spoofed forwarding headers, exact Origin/CSRF/CORS, owner pin/session expiry/revocation, per-operation authorization, bounded streams/rates, log redaction, and service-credential rotation.
- [ ] Real desktop and phone browsers prove login, auth, reconnect, mission/approval/result flows, and no horizontal overflow through the intended HTTPS origins.
- [ ] Confirm domain ownership, Vercel plan eligibility and spend limits, OCI capacity budgets, backup recency, TLS/monitoring ownership, kill switch, and disposable-host rollback rehearsal.
- [ ] Obtain explicit owner approval for the limited public canary and trial window. The local runner is not authorization to deploy or conduct real-provider tasks.
- [ ] Complete all seven daily records and review the evidence; at least 10 real tasks, full CLI parity, complete approval accounting, zero duplicate runs, zero unauthorized successes, zero secret leaks, and a written owner go/no-go are required by day 7.

As of the current repository evidence, G17 and G18 are recorded as passed, G15 final unattended evidence remains pending, public deployment gates are not complete, and the seven-day trial is not started. Keep those states distinct from this synthetic result.

## Evidence crosswalk

| Journey | Existing synthetic proof | What it does not prove |
| --- | --- | --- |
| Create mission | `apps/gateway-poc/test/gateway.test.ts`; `apps/gateway-poc/test/browser.e2e.ts` | Production ingress or real identity-provider authentication |
| Preview/select route | Same gateway test and scoped route capability contract | Production route/capability inventory completeness |
| Execute/reconnect | Same gateway test reconnects the same task/run and verifies CLI-style readback | Real network transitions, proxy buffering, durable event cursor replay |
| Approval | Same gateway test performs explicit approval; API task-outcome coverage reads approval state | Real-user approval behavior at public ingress |
| Browser session and event access | `apps/gateway-poc/test/browser.e2e.ts` uses Chromium with fake OIDC and temporary local services | Deployed TLS, browser/CORS behavior on the public hostname, or phone-device compatibility |
| Result and verification | `apps/api/test/task-outcome.test.ts` | Actual production task quality |
| Interrupted recovery | `apps/api/test/restart-after-crash.test.ts` | A live host crash/recovery drill |
| Needs-you notification | `apps/notifier/test/notifier.test.ts` | A real installed systemd unit or external sink delivery |
| Provider cost/failures | `apps/api/test/provider-lab-status.test.ts`, `provider-lab-report.test.ts`, `usage-run-link.test.ts` | Live provider price, availability, or account entitlement |
| Autopilot acceptance internals | `apps/api/test/acceptance-run.test.ts` (existing P0-4 runner tests) | G15 uninterrupted operational evidence; intentionally not run as part of the daily-driver suite |

The seven-day report follows the existing ADR, not the internal `acceptance_runs` tables or G15 criteria ledger. No schema migration, production behavior, shared Web component, notifier implementation/configuration, or CI workflow is changed here.
