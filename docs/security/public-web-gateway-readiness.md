# Public Web gateway readiness — production gates

**Status:** implementation preparation only. PR #373 is a loopback-only architecture prototype; no production gateway, public ingress, DNS, TLS, Vercel project, OCI change, or live credential is approved by this document.

**Decision:** Vercel static Web frontend + a separately authenticated OCI gateway + the existing private Plane on OCI. Keep SQLite, scheduler, providers, CLI credentials, and execution on their current private host. Use placeholder origins `https://app.example.invalid` and `https://api.example.invalid` until a domain is supplied and deployment is explicitly approved.

## What the current evidence says

| Area | Evidence on this branch | Production status |
|---|---|---|
| Trust boundary | `apps/gateway-poc` refuses non-loopback HTTP origins, requires fake OIDC credentials and blocks `NODE_ENV=production`. The upstream Plane URL is loopback-only. | Not deployable. It is a test harness and is not a production service. |
| Browser OIDC, cookies and CORS | A Chromium Playwright scenario now drives the built Web app, fake OIDC redirects, cookies, CSRF and SSE across two localhost ports. | **Blocked here:** the only system Chromium path is a broken shim; Playwright's pinned Chromium download returned HTTP 403. The spec is committed for a Chromium-enabled CI/host run. |
| Vercel Web and API split origin | The Plane remote listener supports one exact `api.remote.webOrigin`, credentialed preflight for explicit Web methods/headers, and CORS headers on authenticated API responses and raw SSE. Login returns to the configured Web origin. | Real-socket API acceptance passes. The real-Web Chromium scenario passed in draft PR #393's Web UI evidence run (run 54); #393 remains open. Production-domain OIDC, deployed ingress and the final approved hostnames remain unverified. Unrelated-site cookies and preview origins are not supported. |
| Cookie policy | The POC uses an opaque, HttpOnly, host-only, SameSite=Lax cookie with idle/absolute expiry. | `Secure` is absent because the POC is HTTP-only. Production requires HTTPS and a `__Host-` Secure cookie; localhost evidence does not prove browser behavior for final sibling custom domains. |
| Per-operation authorization | The gateway maps exact method/path pairs to dedicated grants; the Plane API tests named `tasks.read,tasks.route` as route-preview-only and deny start/cancel. | The gateway's complete route matrix still needs an automated positive/negative check for every exposed operation and an independent review against Web API calls. |
| Remote workspace paths | The Plane's existing remote listener now returns only configured repository aliases in `repoAllowlist`; a focused test verifies remote alias-based task creation and unchanged local path behavior. | This protects the Plane remote-auth listener. #373's gateway still fronts the local API and remains local-only; the stateless gateway must delegate through the remote-auth boundary before B6 is closed for that topology. |
| Credential rotation | `CredentialStore` now checks credential source metadata on each auth decision and reloads after the API's atomic file rotation. A focused API test proves the old named key returns 401 and the replacement works without a Plane restart. | This covers Plane credential verification only. The future gateway must also reload its upstream secret from a protected credential file and be tested during a live gateway restart. |
| Rollback | A disposable stop/restore rehearsal passed in the local worktree: the old browser session was rejected after restart and the temporary Plane/task/run remained intact. The committed POC integration test does not yet contain this rollback assertion. | Local process/DB rehearsal only, with a committed regression still pending review. No OCI-like host, ingress firewall, Vercel deployment, DNS or TLS renewal has been rehearsed. |
| #381 mission links | The notifier uses `#/missions/<taskId>`; Web already parses `#/missions/<id>`. The browser scenario checks this route form only. | Compatibility only. No notifier source, polling, state, or delivery behavior is part of this work. |

## Trust boundaries and threats

```mermaid
flowchart LR
  B["Owner browser"] -->|"OIDC session, exact Origin, CSRF"| G["Gateway and allowlist"]
  G -->|"named least-privilege credential"| P["Private Plane API"]
  P --> X["SQLite, scheduler, providers"]
  V["Vercel static assets"] --> B
```

- The browser trusts only the configured OIDC issuer and exact `(issuer, subject)` owner pin. It receives no Plane bearer, provider credential, gateway service token, filesystem path, or caller-controlled identity assertion.
- The gateway trusts only its configured app origin and its local/private Plane upstream. A production ingress must strip client-supplied forwarding and identity headers, set a canonical host/protocol contract, and be the only network path to the gateway listener. A direct-origin request must fail closed.
- The Plane trusts the gateway's named service credential and its own route-level capability checks. Keep the Plane listener loopback/private; no generic reverse proxy, arbitrary URL, arbitrary workspace, shell, or process execution path is exposed.
- Vercel serves static files only. It must not carry Plane credentials or act as the auth/API proxy. `VITE_API_BASE_URL` is a public build-time API origin, not a secret.
- Keep the #352 Tailscale remote listener private and retain its proxy-identity checks. Do not repurpose it, expose it, or enable Funnel for public ingress.

### Review findings — 2026-12-08

The POC's current controls are sufficient only for its local fake-only threat model. Its startup guard rejects production mode and non-loopback origins, its upstream is fixed at construction, its operation table is deny-by-default, and its fake integration exercises forged identity, origin/CSRF rejection and a disposable restart. Those properties do not establish the production gateway's trust relationship.

| Boundary / threat | Current control and evidence | Production acceptance still required |
|---|---|---|
| Browser → public API: forged identity, CSRF, stolen or replayed session | Plane-owned OIDC owner pin, exact `webOrigin`, CSRF checks, credentialed CORS, and the sibling-origin Chromium scenario passed in #393 CI. | Keep the browser bearer-free; verify only the final controlled sibling-domain cookie behavior and real OIDC client/callback on an isolated host. Never accept caller-supplied identity headers or URL session tokens. |
| Internet → OCI gateway: host/forwarded-header spoofing and direct listener access | POC refuses non-loopback HTTP and does not enable Fastify `trustProxy`. | Place the app behind a single explicit TLS ingress; accept only the canonical Host; strip inbound `Forwarded`, `X-Forwarded-*`, and identity headers before setting canonical values; bind the gateway to a private socket and prove its direct listener is unreachable externally. |
| Gateway → Plane: confused-deputy/service-key compromise | POC uses a fixed upstream origin and a named service credential with a capability list; no caller authorization header is forwarded. | The remote listener currently trusts the Tailscale Serve proxy contract, including its loopback peer and `Tailscale-User-Login`. Do not inject or reinterpret that header for a public gateway. Define and test a separate gateway transport identity, keep Plane loopback/private, restrict the key to the exact operation grants, and prove direct or forged proxy requests fail closed. |
| Browser route → Plane operation: path/method confusion or privilege expansion | Gateway matches exact method/path rules, denies unmatched routes and constrains task-create/start bodies; the fake suite covers selected allowed and denied operations. | Produce a positive/negative test for every exposed method/path and grant, including task ownership/alias boundaries, query handling, encoded paths, body fields and upstream status/header forwarding. Keep every new UI API call denied until added to the reviewed matrix. |
| Credential compromise or stale authorization | Plane rotates named keys and checks its credential file on each authorization; prototype uses a configured credential in memory. | Load the service key only from protected service credentials; test staged rotation and zero-grace revocation against the isolated Plane while observing the expected old/new-key outcomes. Rotate only the gateway identity, never the notifier or CLI credentials. |
| Request flood, expensive starts or stream exhaustion | Prototype has a 64 KiB body cap and process-local login/read/write/stream counters. | Add bounded global and per-session request, task-start, active-run, stream-count and maximum-stream-lifetime controls at the gateway and ingress. Prove caps under concurrent load and define alerts/disable-starts behavior. |
| Gateway outage or bad release | Fake integration stops and restarts the gateway while the fake Plane remains available; it verifies old in-memory sessions fail. | On a disposable host, verify the Plane, SQLite, scheduler and active run remain intact; disable ingress, restore the prior gateway artifact/config, revoke browser/service credentials and prove public API unreachability. No real production OCI evidence exists. |

**Decision:** Keep the gateway non-deployable until the gateway-to-Plane transport is separately specified and tested. The current remote listener is Tailscale-specific; the local POC's in-memory OIDC/session implementation is not the production session authority. Production direction remains a stateless constrained gateway that preserves Plane-owned OIDC/session checks, but its proxy trust identity and header contract are an open design decision.

## Operation-to-capability contract

This is the V1 gateway's maximum surface. Any additional UI request needs a reviewed row here and a route-level test before exposure.

| Browser operation | Gateway route | Plane grant | Production decision |
|---|---|---|---|
| Read workspace aliases and task list | `GET /api/workspace`, `GET /api/tasks` | `tasks.read` | Allow |
| Read one task and progress/handoff Markdown | `GET /api/tasks/:id`, `GET /api/tasks/:id/files/{progress,handoff}.md` | `tasks.read` | Allow only an exposed repository/task |
| Read event history | `GET /api/tasks/:id/events` | `events.read` | Allow only task-owned history |
| Open/reopen event stream | `GET /api/tasks/:id/events/stream` | `events.stream` | Reauthorize each connection; no data-bearing URL token |
| Create task in configured repository alias | `POST /api/tasks` | `tasks.create` | Allow constrained fields; no raw path or operator knob |
| Preview/record route | `POST /api/tasks/:id/route` | `tasks.route` | Explicit write grant; never infer from `tasks.read` |
| Start task | `POST /api/tasks/:id/start` | `tasks.start` | Explicit write grant and idempotency; no hidden retry |
| Approve/respond to pending request | `POST /api/tasks/:id/input` | `approvals.respond` | Explicit user action, pending request bound to task |
| Cancel task | `POST /api/tasks/:id/cancel` | `tasks.cancel` | Explicit user action |
| Any other API route or method | `*` | none | Deny; never proxy through |

Use the exact service grants above. Do not grant `commands.write`, broad operator/Autopilot grants, configuration writes, schedule controls, registry mutation, MCP administration, or session input delivery.

## Request and stream budgets

The POC currently enforces 64 KiB request bodies, 5 login attempts per IP/minute, 120 reads per session/minute, 12 writes per session/minute, and 2 concurrent streams per session. These limits are process-local, reset on restart, and do not cover every unauthenticated/global ingress request. The POC has **no maximum stream lifetime, aggregate instance cap, or provider-start budget**; these are not acceptable production claims.

Use these initial single-owner production acceptance budgets pending load evidence:

| Budget | Initial cap | Required behavior |
|---|---:|---|
| Request body | 64 KiB | Reject larger bodies before parsing/upstream forwarding. |
| Login | 5/IP/minute | Return 429 with `Retry-After`; enforce at ingress and app. |
| Reads | 120/session/minute | 429; do not refresh idle expiry for polling. |
| Writes | 12/session/minute | 429; task start also requires a separate start budget and idempotency key. |
| SSE | 2/session and 4/gateway instance | Authenticate before response headers; 429 when full; close on logout/revoke or 15-minute maximum lifetime; clients reconnect and re-read durable state. |
| New task starts | 3/session/hour; 3 active gateway-started runs | Return 429/503 without retry; provide a gateway-wide disable-new-starts switch. |

These are reviewable starting caps, not demonstrated capacity. Before any public canary, run a disposable load exercise and revise only from recorded CPU, memory, WAL, stream duration, reconnect, and request metrics. Bound and redact audit storage. A single gateway process is the assumed topology; if that changes, session revocation, budgets and stream caps need shared state.

## Session and credential lifecycle

- Browser sessions: opaque random cookie; server-side hash only; 30-minute idle and 12-hour absolute expiry; only a real interaction refreshes idle expiry; no localStorage or URL token. Logout revokes that session and clears the cookie. Restart revokes all sessions in the current in-memory prototype. Production must use `Secure; HttpOnly; Path=/; SameSite=Lax` and no `Domain` attribute; consider `__Host-` prefix after verifying callback behavior on the final host.
- OIDC: fixed issuer, client ID and callback on the API origin; validate state, nonce, PKCE, issuer, audience and exact owner pin. Never accept a return URL from a request. OIDC provider logout/token revocation is not a substitute for invalidating the local session.
- Plane service credential: store a dedicated `api-credential.gateway.json` with mode 0600 in a root-owned directory; gateway process gets a read-only service-manager credential copy. The name is independent of `api-credential.notifier.json` from #381 and the main CLI credential.
- Normal rotation: generate the next named `gateway` key with the exact grant list and configured grace; update the protected gateway credential file, restart/reload only the gateway, confirm its health and an authenticated read, then allow the configured grace to expire and prove the old key receives 401. Plane auth now notices atomic credential-file changes on its next authorization decision without restarting the Plane.
- Emergency revocation: first disable public ingress; rotate the named `gateway` credential with zero grace using an approved isolated config override, update the gateway secret copy and restart the gateway; verify old bearer rejection at the Plane and old browser session rejection at the gateway. No public revoke endpoint exists. Do not rotate the notifier or main CLI key for a gateway incident. Record timestamps, key IDs (never values), responses, and audit outcomes.
- The gateway prototype accepts its upstream token as an in-memory string. File-backed secret loading, service-manager credential wiring, restart sequencing and OIDC-client-secret rotation remain implementation gates.

## Disposable security and rollback evidence

From repository root, use the pinned Node/pnpm versions. All task/run data is under temporary directories and uses a fake provider, a loopback fake OIDC issuer, fake credentials, and a temporary Git repository. The tests make no external provider, cloud, DNS, or Vercel calls.

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm --filter @agent-plane/api exec vitest run test/mcp-api-grants.test.ts
corepack pnpm --filter @agent-plane/gateway-poc typecheck
corepack pnpm --filter @agent-plane/gateway-poc test
CHROMIUM_PATH=/path/to/chromium corepack pnpm --filter @agent-plane/gateway-poc test:browser
```

Expected assertions include wrong/unauthenticated browser access rejection, exact owner OIDC callback, session cookie properties, exact-origin CORS, CSRF rejection/acceptance, task deep-link parsing, authenticated SSE, denied out-of-surface operation, old-key rejection after rotation, no secret/goal in audit, and a gateway stop/restore with the existing Plane/task/run intact and old browser session invalidated.

**Observed before this slice:** `corepack pnpm typecheck`, `corepack pnpm lint`, and `corepack pnpm test` passed on the #387 worktree. The API suite passed 2,680 tests (85 skipped); Web passed 214, CLI passed 89, and the committed gateway fake integration passed 1/1. The browser spec and production-gateway Web build completed, but the browser scenario could not execute: `/usr/bin/chromium` points to a missing `/usr/lib/chromium/chromium`, and Playwright's pinned browser download returned HTTP 403. The focused API grant/rotation suite passed 22/22, and gateway typecheck passed. Do not mark browser security verified until the spec passes on a Chromium-enabled runner.

**Remote workspace projection slice:** a new API test verifies that the existing remote-auth listener returns aliases rather than repository paths, resolves a remote task-create alias, rejects a raw path without echoing it, and leaves local `/api/workspace` output unchanged. This does not yet close #373 B6 for the gateway POC, which still fronts the local Plane API.

**Split-origin remote-auth slice:** real-socket API coverage passes. The real-Web browser scenario passed on Chromium in draft PR #393 CI (run 54), although that workflow change is not yet merged. This verifies fake-OIDC session, cookie, CSRF and SSE behavior on sibling HTTPS origins; it does not verify the real IdP or deployed production domain. The gateway remains local-only and its upstream trust contract remains open.

Local evidence does not prove the OCI ingress firewall, DNS, public TLS, Vercel policy, real IdP, cookie behavior on sibling production hosts, externally unreachable Plane port, or OCI host rollback. Those require a disposable isolated host and later an explicit production deployment approval.

## Remaining Vercel, OCI, DNS and TLS steps

1. **Finish implementation gates:** run the browser suite on Chromium; add positive and negative authorization tests for every table row; add aggregate/start/stream lifetime limits and tests; load service/OIDC secrets from protected credential files; review headers, redirects, audit retention, error redaction and session revocation. Update this document from evidence, not intention.
2. **Disposable host rehearsal:** create an isolated, non-production Linux host or local VM with no provider secrets and a temporary Plane DB. Install gateway as a dedicated unprivileged service from an immutable artifact; expose only a loopback gateway port behind a test ingress; prove Plane/API port is unreachable from an external test client; exercise TLS renewal and stop/restore rollback; collect commands, SHA, redacted logs, listener/port scan, session/key revocation and task/run readback. Destroy the host after evidence capture.
3. **Vercel project preparation:** only after the owner confirms Hobby eligibility for personal/non-commercial use and usage limits, create a dedicated project from this repository, set root/build/output settings for the Web package, build with `VITE_API_BASE_URL=https://api.example.invalid`, and verify the generated static assets contain no secret. Do not add a Vercel API function or rewrite.
4. **OCI gateway preparation:** choose a dedicated service user, immutable artifact, protected config/secret files, systemd unit, health check, logs/metrics, exact API listen socket and ingress/firewall allowlist. Keep the Plane listener loopback/private. Measure host CPU/RAM/disk/WAL headroom and confirm recent backup/restore evidence before any canary.
5. **DNS/TLS (not authorized yet):** after a real domain is supplied and explicit approval is given, add the Vercel app hostname CNAME and the OCI API hostname A/AAAA or chosen ingress target. Issue automatic-renewal TLS certificates for both; redirect HTTP to HTTPS; verify certificate chain/hostname/renewal and set HSTS only after HTTPS is stable. Do not put real names or records in the repository.
6. **Canary approval:** submit the exact artifact SHA, Vercel project, host, ports, ingress rules, DNS changes, TLS method, cost cap, test evidence and rollback operator commands for approval before changing production OCI, publishing Vercel, or making either hostname public.

Rollback order after an approved canary: disable the ingress rule first; verify the public API is unreachable and the Plane remains private; revoke gateway browser sessions and service key; stop the gateway only; restore the prior gateway artifact/config; leave Plane, scheduler, backups, heartbeat and active task state intact; restore the previous static frontend separately if needed. Verify via local CLI readback and port reachability. A gateway rollback must never restore or replace the Plane database for an ingress-only change.
