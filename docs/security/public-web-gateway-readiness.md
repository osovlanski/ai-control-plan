# Public Web gateway readiness — production gates

**Status:** implementation preparation only. PR #373 is a loopback-only architecture prototype; no production gateway, public ingress, DNS, TLS, Vercel project, OCI change, or live credential is approved by this document.

**Proposed topology:** Vercel static Web frontend → OCI TLS ingress → stateless Gateway → dedicated public Plane remote-auth listener on the same OCI host over a permission-restricted Unix socket. Plane remains the OIDC/session authority; the gateway is a stateless route allowlist and does not hold a Plane bearer. Keep SQLite, scheduler, providers, CLI credentials, and execution on their current private host. Use placeholder origins `https://app.example.invalid` and `https://api.example.invalid` until a domain is supplied and deployment is explicitly approved.

## What the current evidence says

| Area | Evidence on this branch | Production status |
|---|---|---|
| Trust boundary | `apps/gateway-poc` refuses non-loopback HTTP origins, requires fake OIDC credentials and blocks `NODE_ENV=production`. The upstream Plane URL is loopback-only. | Not deployable. It is a test harness and is not a production service. |
| Browser OIDC, cookies and CORS | The split-origin Plane remote-auth scenario drove the real Web app in Chromium via #393 CI. | PASS for fake OIDC, host-only Secure cookie, CSRF and authenticated SSE across sibling HTTPS test origins. The separate gateway-POC browser scenario remains unverified; neither test proves the real IdP or deployed domain. |
| Vercel Web and API split origin | The Plane remote listener supports one exact `api.remote.webOrigin`, credentialed preflight for explicit Web methods/headers, and CORS headers on authenticated API responses and raw SSE. Login returns to the configured Web origin. | Real-socket API acceptance and the real-Web Chromium scenario passed in #393 CI; #393 is merged. The test uses fake OIDC. Production-domain OIDC, deployed ingress and final hostnames remain unverified. Unrelated-site cookies and preview origins are not supported. |
| Cookie policy | The POC uses an opaque, HttpOnly, host-only, SameSite=Lax cookie with idle/absolute expiry. The Plane remote-auth browser case verifies an HttpOnly, Secure, host-only `__Host-` cookie. | Production still needs the approved sibling hostnames and real IdP callback test; unrelated-site cookies and Vercel preview origins are unsupported. |
| Per-operation authorization | The gateway maps exact method/path pairs to dedicated grants; the Plane API tests named `tasks.read,tasks.route` as route-preview-only and deny start/cancel. | The gateway's complete route matrix still needs an automated positive/negative check for every exposed operation and an independent review against Web API calls. |
| Remote workspace paths | The Plane's existing remote listener now returns only configured repository aliases in `repoAllowlist`; a focused test verifies remote alias-based task creation and unchanged local path behavior. | The #373 POC still fronts the local API and remains local-only. The proposed production gateway must use only the remote-auth listener over the restricted local socket; it must never reach the privileged local API port. |
| Credential rotation | `CredentialStore` reloads after atomic named-key rotation, verified by an API test. | The proposed stateless gateway has no Plane bearer to rotate. Protected Plane OIDC client-secret rotation, gateway TLS-key renewal and Plane-owned browser-session revocation still need an isolated rehearsal. The POC's named gateway token is not part of the proposed topology. |
| Rollback | A disposable stop/restore rehearsal passed in the local worktree: the old browser session was rejected after restart and the temporary Plane/task/run remained intact. The committed POC integration test does not yet contain this rollback assertion. | Local process/DB rehearsal only, with a committed regression still pending review. No OCI-like host, ingress firewall, Vercel deployment, DNS or TLS renewal has been rehearsed. |
| #381 mission links | The notifier uses `#/missions/<taskId>`; Web already parses `#/missions/<id>`. The browser scenario checks this route form only. | Compatibility only. No notifier source, polling, state, or delivery behavior is part of this work. |

## Trust boundaries and threats

```mermaid
flowchart LR
  B["Owner browser"] -->|"OIDC session, exact Origin, CSRF"| G["Gateway and allowlist"]
  G -->|"restricted Unix socket; no bearer"| P["Private Plane remote-auth"]
  P --> X["SQLite, scheduler, providers"]
  V["Vercel static assets"] --> B
```

- The browser trusts only the configured OIDC issuer and exact `(issuer, subject)` owner pin. It receives no Plane bearer, provider credential, gateway service token, filesystem path, or caller-controlled identity assertion.
- The gateway trusts only its configured app origin and its local/private Plane upstream. A production ingress must strip client-supplied forwarding and identity headers, set a canonical host/protocol contract, and be the only network path to the gateway listener. A direct-origin request must fail closed.
- The proposed Plane gateway transport trusts only access to a Unix socket whose directory and socket ACLs are controlled by the OS. It does not trust a gateway-supplied user identity or bearer. Plane OIDC session, CSRF and route-level grants remain authoritative. Keep the privileged local API loopback-only and inaccessible to the gateway account.
- Vercel serves static files only. It must not carry Plane credentials or act as the auth/API proxy. `VITE_API_BASE_URL` is a public build-time API origin, not a secret.
- Keep the #352 Tailscale remote listener private and retain its proxy-identity checks. Do not repurpose it, expose it, or enable Funnel for public ingress.

### Review findings — 2026-12-08

The POC's current controls are sufficient only for its local fake-only threat model. Its startup guard rejects production mode and non-loopback origins, its upstream is fixed at construction, its operation table is deny-by-default, and its fake integration exercises forged identity, origin/CSRF rejection and a disposable restart. Those properties do not establish the production gateway's trust relationship.

| Boundary / threat | Current control and evidence | Production acceptance still required |
|---|---|---|
| Browser → public API: forged identity, CSRF, stolen or replayed session | Plane-owned OIDC owner pin, exact `webOrigin`, CSRF checks, credentialed CORS, and the sibling-origin Chromium scenario passed in #393 CI. | Keep the browser bearer-free; verify only the final controlled sibling-domain cookie behavior and real OIDC client/callback on an isolated host. Never accept caller-supplied identity headers or URL session tokens. |
| Internet → OCI gateway: host/forwarded-header spoofing and direct listener access | POC refuses non-loopback HTTP and does not enable Fastify `trustProxy`. | Place the app behind a single explicit TLS ingress; accept only the canonical Host; strip inbound `Forwarded`, `X-Forwarded-*`, and identity headers before setting canonical values; bind the gateway to a private socket and prove its direct listener is unreachable externally. |
| Gateway → Plane: confused-deputy or local privilege escalation | POC uses a fixed upstream and a named service credential, but owns its own in-memory browser session. | Proposed production contract uses a filesystem-restricted UDS to Plane remote-auth, no gateway bearer/session, and no Tailscale identity claim. Implement and test socket ACLs, direct-TCP denial, header stripping and Plane-owned OIDC/CSRF/grants before enabling it. |
| Browser route → Plane operation: path/method confusion or privilege expansion | Gateway matches exact method/path rules, denies unmatched routes and constrains task-create/start bodies; the fake suite covers selected allowed and denied operations. | Produce a positive/negative test for every exposed method/path and grant, including task ownership/alias boundaries, query handling, encoded paths, body fields and upstream status/header forwarding. Keep every new UI API call denied until added to the reviewed matrix. |
| Credential compromise or stale authorization | Plane rotates named local API credentials; current gateway POC uses an in-memory upstream token. | Proposed gateway has no Plane bearer. Rehearse Plane OIDC client-secret replacement, gateway TLS-key renewal, and Plane-owned browser-session revocation on an isolated host. Do not rotate notifier or CLI credentials. |
| Request flood, expensive starts or stream exhaustion | Prototype has a 64 KiB body cap and process-local login/read/write/stream counters. | Add bounded global and per-session request, task-start, active-run, stream-count and maximum-stream-lifetime controls at the gateway and ingress. Prove caps under concurrent load and define alerts/disable-starts behavior. |
| Gateway outage or bad release | Fake integration stops and restarts the gateway while the fake Plane remains available; it verifies old in-memory sessions fail. | On a disposable host, verify Plane, SQLite, scheduler and active run remain intact; disable ingress, restore the prior gateway artifact/config, revoke Plane browser sessions and prove public API unreachability. No real production OCI evidence exists. |

Phases 2A, 2B and 2B.1 delivered the opt-in Plane Unix listener, bearer-free Gateway, and protected socket startup and peer ownership checks. Phase 2C.1 adds a development read surface. Deployment still requires disposable-host confinement and ingress evidence. [Remote-auth ADR](../adr/remote-auth-design.md#colocated-oci-gateway-transport)

## Phase 2C.1 development read matrix

The Gateway accepts these exact HTTP/1.1 routes with zero request body bytes. Only the OIDC callback accepts a query string. The Plane requires a public-audience OIDC session and checks the listed grant exactly from `api.publicRemote.grants`. This setting accepts `tasks.read`, `routing.read`, and `verification.read` as independent grants. Task IDs are canonical `AG-` IDs, and verification uses canonical Harness `es_` session UUIDs.

| Method and path | Required capability | Public response and scope |
|---|---|---|
| `GET /api/auth/login`, `GET /api/auth/callback` | None | Existing OIDC transaction and reviewed redirects/cookies |
| `GET /api/auth/session` | Public session | Existing session description and the public session's grants |
| `POST /api/auth/activity`, `POST /api/auth/logout` | Public session and CSRF | Existing idle-expiry response or logout |
| `GET /api/workspace` | `tasks.read` | Existing workspace label and repository aliases |
| `GET /api/tasks` | `tasks.read` | Up to 100 newest published missions by creation time, with `id`, repository alias, state, and creation/update timestamps |
| `GET /api/tasks/:id` | `tasks.read` | The same mission fields plus `verificationSessionId`, populated only with `verification.read` and an eligible Harness session |
| `GET /api/tasks/:id/routing` | `routing.read` | Task ID and latest decision timestamp, whether a candidate was selected, and a fixed rule category. Decision is null until recorded |
| `GET /api/sessions/:id/verification` | `verification.read` | Session and task IDs, most recent recorded verification state and stored boolean verdict. Result is null before any recorded run. The verdict is null until available |
| `OPTIONS` on session, activity, logout, workspace and the four mission reads | None | Exact Web Origin and the matching method. POST preflight requires `x-csrf-token`. GET preflight requires no requested headers |
| All other methods and routes | None | Denied, including HEAD, task creation, route recording, start, cancellation, approval responses, event history, SSE, and task Markdown |

Membership comes from the current workspace database and an exact `mcp.repos` alias whose path also appears in the workspace's repository allowlist. Repo-less tasks and child-path matches are outside scope. For verification, the run and accepted execution request must belong to the same task and point to a recorded repository identity for that published repository in the database workspace. An untargeted legacy execution request is outside scope. The Plane returns the same 404 for unknown and out-of-scope resources.

The projections omit mission goal and constraint text, raw paths, provider session references, assistant/model configuration, route explanations and candidates, verification commands, check output and artifacts. The Gateway checks the exact JSON fields, enums and requested IDs before sending the bounded response. The Plane checks its projection even on direct UDS calls. Both hops admit at most 480 mission read attempts per minute and 180 per canonical client IP. The Gateway also admits at most 120 per process-keyed candidate-cookie digest. The Plane enforces its configured authenticated-session read limit, 120 per minute by default. Rejected attempts return 429 with `Retry-After`. Polling leaves the idle deadline unchanged.

### Client read dependencies

| Consumer | Existing reads | Coverage in this phase |
|---|---|---|
| Web mission list and board | `/api/workspace`, `/api/tasks`, assistants, cooldowns, task detail and task sessions | Aliases and projected list/detail are available. The board currently expects the richer private task shape, including goal and execution data. |
| Web mission inspection | Task detail, routing, sessions, individual session detail, events/SSE, checkpoints, handoffs, comparison, context, composition, provenance and task links | Projected task detail, routing and verification are available. Existing inspection panels rely on additional routes and private response shapes. |
| Spotlight | Static destination search. Selecting a destination mounts its usual screen | No Spotlight endpoint. Destination screens retain their existing dependencies. |
| Command Shell | The board's list feeds `:status`, `:task ls` and `:inbox`. `:task show` and inspection tabs use selected-task snapshots, task/session detail, approvals, events, verification, context, composition budget and checkpoints | The four public reads provide metadata for a future public-mode client. Existing command and screen parity is deferred. |

### Phase 2C.1b Web mode

Set `VITE_WEB_MODE=public-read-only` and `VITE_API_BASE_URL=https://api.example.invalid` at Web build time. The second value must be the exact HTTPS Gateway origin. The public client uses the existing mission navigation, register rows and Spotlight, with projected mission metadata, routing and verification. Its reads run on navigation or explicit retry. Session activity uses the reviewed auth operation on real input, and the browser clears mission data when the session expires.

A session with `routing.read` alone can open a known mission link. Discovering missions and their verification session IDs requires `tasks.read`. A session with only `verification.read` has no way to discover a verification session ID through the public Web. The split-origin Gateway does not expose the `Retry-After` response header to browser JavaScript, so the UI shows a wait-and-retry message when it receives a 429.

Run the Chromium scenario on Linux with `pnpm --filter @agent-plane/web test:e2e public-read-only.spec.ts`. It builds the public Web, uses temporary persistence and fake OIDC, and serves test HTTPS sibling origins. The API TLS fixture forwards to the real Gateway Unix socket, which connects to the real Plane Unix socket. Playwright attaches viewport screenshots and an allowlist-checked capture of request methods, paths and statuses.

The operation table below records the broader V1 design. The Phase 2C.1 allowlist above is the surface implemented here.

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

Configure the public Plane listener with the exact grants above; do not issue a Gateway bearer. Do not grant `commands.write`, broad operator/Autopilot grants, configuration writes, schedule controls, registry mutation, MCP administration, or session input delivery.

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

- Browser sessions: opaque random cookie; server-side hash only; 30-minute idle and 12-hour absolute expiry; only a real interaction refreshes idle expiry; no localStorage or URL token. Logout revokes that session and clears the cookie. Restart revokes all sessions in the current in-memory prototype. Production must use `Secure; HttpOnly; Path=/; SameSite=Lax`, the `__Host-` prefix and no `Domain` attribute; verify callback behavior on the approved host before deployment.
- OIDC: fixed issuer, client ID and callback on the API origin; validate state, nonce, PKCE, issuer, audience and exact owner pin. Never accept a return URL from a request. OIDC provider logout/token revocation is not a substitute for invalidating the local session.
- Proposed gateway: do not provision a Plane API bearer for the gateway. It forwards the browser's Plane-owned cookie and CSRF header through the OS-restricted socket, strips caller-supplied Authorization and identity headers, and applies the deny-by-default operation map. This removes a second reusable Plane credential and keeps the #381 notifier key separate.
- Plane OIDC client secret: keep it in a protected Plane-only file. Rehearse replacement and Plane restart on the disposable host, then verify new login works, the retired secret is rejected by the IdP, and old browser sessions are explicitly revoked through the local operator recovery path.
- Ingress TLS key: store it only in the separate TLS ingress service's protected certificate directory. Rehearse certificate renewal/reload and rollback without altering Plane state.
- Emergency response: disable public ingress first, revoke Plane browser sessions through local recovery, replace/withdraw the affected OIDC or TLS key, and verify that no old session succeeds. Record timestamps and key identifiers, never key values. These procedures are proposals until the disposable rehearsal passes.
- The local POC still owns an in-memory session and accepts an upstream token. Neither mechanism is carried into the proposed production topology.

## Disposable security and rollback evidence

From repository root, use the pinned Node/pnpm versions. All task/run data is under temporary directories and uses a fake provider, a loopback fake OIDC issuer, fake credentials, and a temporary Git repository. The tests make no external provider, cloud, DNS, or Vercel calls.

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm --filter @agent-plane/api exec vitest run test/mcp-api-grants.test.ts
corepack pnpm --filter @agent-plane/gateway-poc typecheck
corepack pnpm --filter @agent-plane/gateway-poc test
CHROMIUM_PATH=/path/to/chromium corepack pnpm --filter @agent-plane/gateway-poc test:browser
```

Expected assertions include wrong/unauthenticated browser access rejection, exact owner OIDC callback, session cookie properties, exact-origin CORS, CSRF rejection/acceptance, task deep-link parsing, authenticated SSE, denied out-of-surface operation, OIDC secret/session revocation evidence, no secret/goal in audit, and a gateway stop/restore with the existing Plane/task/run intact and old browser session invalidated. The proposed production gateway has no reusable Plane service key. Replace Gateway bearer rotation with UDS access withdrawal and connection termination; retain existing named-key regression tests for local credentials.

**Earlier local evidence:** `corepack pnpm typecheck`, `corepack pnpm lint`, and `corepack pnpm test` passed on the #387 worktree. The API suite passed 2,680 tests (85 skipped); Web passed 214, CLI passed 89, and the committed gateway fake integration passed 1/1. The browser spec and production-gateway Web build completed, but that local browser scenario could not execute because `/usr/bin/chromium` pointed to a missing `/usr/lib/chromium/chromium` and Playwright's pinned browser download returned HTTP 403. The focused API grant/rotation suite passed 22/22, and gateway typecheck passed. The later #393 Chromium CI run closes the browser execution gap for fake OIDC on sibling HTTPS test origins only; real IdP and production-host behavior remain unverified.

**Remote workspace projection slice:** a new API test verifies that the existing remote-auth listener returns aliases rather than repository paths, resolves a remote task-create alias, rejects a raw path without echoing it, and leaves local `/api/workspace` output unchanged. This does not yet close #373 B6 for the gateway POC, which still fronts the local Plane API.

**Split-origin remote-auth slice:** real-socket API coverage passes. The real-Web browser scenario passed on Chromium in merged PR #393 CI (run 54). This verifies fake-OIDC session, cookie, CSRF and SSE behavior on sibling HTTPS origins; it does not verify the real IdP or deployed production domain. The gateway remains local-only and its upstream trust contract remains open pending implementation of the UDS proposal below.

Local evidence does not prove the OCI ingress firewall, DNS, public TLS, Vercel policy, real IdP, cookie behavior on sibling production hosts, externally unreachable Plane port, or OCI host rollback. Those require a disposable isolated host and later an explicit production deployment approval.

## Remaining Vercel, OCI, DNS and TLS steps

1. **Finish implementation gates:** add positive and negative authorization tests for every table row; implement the Unix-socket transport and deny direct access; add aggregate/start/stream lifetime limits and tests; protect Plane OIDC and gateway TLS credentials; review headers, redirects, audit retention, error redaction and Plane-owned session revocation. Update this document from evidence, not intention.
2. **Disposable host rehearsal:** create an isolated, non-production Linux host or local VM with no provider secrets and a temporary Plane DB. Install gateway as a dedicated unprivileged service from an immutable artifact; expose only a restricted ingress-to-Gateway Unix socket behind a test TLS ingress; prove Plane/API port is unreachable from an external test client; exercise TLS renewal and stop/restore rollback; collect commands, SHA, redacted logs, listener/port scan, session/key revocation and task/run readback. Destroy the host after evidence capture.
3. **Vercel project preparation:** only after the owner confirms Hobby eligibility for personal/non-commercial use and usage limits, create a dedicated project from this repository, set root/build/output settings for the Web package, build with `VITE_API_BASE_URL=https://api.example.invalid`, and verify the generated static assets contain no secret. Do not add a Vercel API function or rewrite.
4. **OCI gateway preparation:** choose a dedicated gateway service user, immutable artifact, protected ingress-only TLS and Plane-only OIDC files, systemd units, health checks, logs/metrics, restricted Plane Unix socket and ingress/firewall allowlist. Give the gateway account no Plane database, provider, CLI or local API access. Measure host CPU/RAM/disk/WAL headroom and confirm recent backup/restore evidence before any canary.
5. **DNS/TLS (not authorized yet):** after a real domain is supplied and explicit approval is given, add the Vercel app hostname CNAME and the OCI API hostname A/AAAA or chosen ingress target. Issue automatic-renewal TLS certificates for both; redirect HTTP to HTTPS; verify certificate chain/hostname/renewal and set HSTS only after HTTPS is stable. Do not put real names or records in the repository.
6. **Canary approval:** submit the exact artifact SHA, Vercel project, host, ports, ingress rules, DNS changes, TLS method, cost cap, test evidence and rollback operator commands for approval before changing production OCI, publishing Vercel, or making either hostname public.

Rollback order after an approved canary: disable the ingress rule first; verify the public API is unreachable and the Plane remains private; revoke Plane browser sessions through local recovery; stop the gateway only; restore the prior gateway artifact/config and, separately if needed, ingress TLS configuration; leave Plane, scheduler, backups, heartbeat and active task state intact; restore the previous static frontend separately if needed. Verify via local CLI readback and port reachability. A gateway rollback must never restore or replace the Plane database for an ingress-only change.

## Architecture review resolution

The normative trust contract is the colocated transport section of `docs/adr/remote-auth-design.md`. This matrix does not authorize runtime changes.

| Finding | Required acceptance evidence |
|---|---|
| Private Tailscale coexistence | Separate public UDS and existing private TCP listeners; separate origins, session audiences and proxy validators. Cross-transport cookies, state and forged identity headers fail; private CLI and Tailscale regression passes. |
| Local API isolation | Dedicated Gateway account, AF_UNIX-only confinement, private network namespace, restricted mounts and no inherited TCP descriptors. Prove the actual service cannot connect to private/local TCP or unexpected sockets. UDS ACLs alone are insufficient. |
| Credential lifecycle | No Gateway bearer; prove protected Plane-only OIDC and ingress-only TLS loading, isolated rotation, public session revocation, socket access withdrawal and termination of existing connections. |
| Client IP | Single TLS ingress derives IP from network peer and overwrites headers; Gateway accepts only restricted ingress UDS and validates canonical metadata. Spoofed/duplicate headers fail closed. |
| Budgets | Global and per-IP admission before bounded keyed-cookie-digest accounting; no raw cookie storage. Plane owns authoritative session/start/active-run limits, including restart reconciliation. Test churn, caps, maximum SSE lifetime, revocation and cleanup. |
| Gateway compromise | Plane independently denies unreviewed operations and grants even on its authenticated public socket; private grants never leak into public policy. |

The private Tailscale listener stays unchanged. Production uses the existing Plane Secure, HttpOnly, host-only SameSite=Strict cookie policy; POC Lax is not the production policy. The ingress owns TLS; Gateway receives no TLS private key. Disposable-host evidence remains pending. Deployment requires separate approval.
