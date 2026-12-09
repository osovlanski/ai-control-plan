# ADR: Public authenticated Web for Personal Daily Driver V1

**Status:** Architecture accepted for a local prototype; no public deployment authorized.

**Implementation update (2026-12-09):** See the [Public Web Gateway readiness roadmap](../security/public-web-gateway-readiness.md) for the merged read-only implementation and current acceptance gates. The [colocated transport ADR](remote-auth-design.md#colocated-oci-gateway-transport) specifies the bearer-free Unix-socket design and supersedes this proposal's Gateway service credential and rollback assumptions.

**Date:** 2026-12-07

**Scope:** One owner, one Agentic OS workspace, public browser access, mobile browser support. The production execution Plane and its SQLite database stay on OCI. This is not a multi-tenant service.

## Decision

Target **Vercel Hobby for the static Web frontend, plus a public HTTPS ingress to a small, separately authenticated Web gateway on OCI; keep the Plane API and execution process private on OCI**. Use app.<owned-domain> for Vercel and api.<owned-domain> for the OCI gateway so both origins are same-site. The ingress must not route arbitrary requests to the privileged Plane API. The gateway exposes a deliberate Personal Daily Driver API allowlist, verifies the owner's application session and command grant on every request, and calls the local Plane through a private, independently authenticated channel using a least-privilege service identity.

This is an architecture decision, not a deployable configuration today. PR #352 is merged and verifies private Mobile Web over Tailscale Serve; it does not grant public access. Reuse its UI, OIDC owner pin, session, CSRF, authorization and reconnect behavior where possible, but add a distinct public ingress/gateway contract. Do not weaken or repurpose the Tailscale identity check, trust caller-supplied identity headers, expose the existing local or remote Plane listener, or enable Tailscale Funnel.

Keep the Plane single-host and single-writer. Do not move the SQLite DB, repositories, provider CLI sessions, scheduler, execution workers, backups or production credentials to a Web host. OCI remains the owner of task execution, provider authentication, scheduling and approval state.

## Why this is the smallest viable target

The app is a persistent Fastify process using better-sqlite3/WAL, ordered migrations, local repositories and spawned provider CLIs. It owns long-lived runs, a scheduler, recovery and checkpoints. Web is a React/Vite client; Vite's /api proxy is a development convenience, not a production gateway. The API currently starts its local listener and, when configured, a second loopback remote listener. The remote listener requires a strict Tailscale Serve proxy contract plus a Google OIDC owner session. It does not support arbitrary public proxies.

The user experience can be public while execution remains private: Vercel serves only static assets; the browser calls the separately authenticated OCI gateway; only the gateway is reachable from its ingress; gateway-to-Plane traffic stays on the OCI host and authenticates as a dedicated service. Use an exact credentialed CORS allowlist for the Vercel origin, host-only API cookies and authenticated SSE. Do not proxy Plane traffic through Vercel Functions. This avoids a distributed worker protocol, database migration, provider-login migration and dual schedulers. The existing Vercel Hobby account and Pocketknife deployment patterns can reduce setup work, but Agentic OS is a pnpm monorepo and its build/project settings need their own verification.

## Topology and trust boundaries

~~~mermaid
flowchart LR
  B["Owner phone or desktop"] -->|"HTTPS static app"| V["Vercel Hobby frontend"]
  B -->|"HTTPS + app session"| G["Public OCI gateway"]
  G -->|"private authenticated API"| P["Private Plane API and SQLite"]
  P -->|"local processes and credentials"| X["OCI execution and providers"]
~~~

The browser never receives a Plane bearer credential, provider credential, gateway service credential, workspace filesystem path or raw identity assertion. The Plane has no public listener. The ingress can reach only the gateway port/socket. Gateway-to-Plane transport is loopback or a Unix socket with OS peer restrictions plus a dedicated, revocable, least-privilege service credential; use TLS/mTLS if that hop ever leaves the host. Network privacy alone is not authorization.

The gateway must bind the browser session to the single configured owner and workspace. Every route maps to an explicit read or command capability; no catch-all proxy, arbitrary URL, user-selected workspace, generic commands.write pass-through, or caller-controlled header forwarding. Keep scheduler, Autopilot operations, credential/configuration changes, provider catalog refresh, MCP administration and other operator-local capabilities unavailable from the public gateway in V1. Explicit approval remains an application operation and is never inferred or auto-approved by the gateway.

## Options considered

| Option | Security and private Plane | Cost assumption | Complexity, persistence and SSE | Mobile and rollback | Decision |
| --- | --- | --- | --- | --- | --- |
| **1. OCI frontend + OCI gateway** | Only the gateway is public. Plane API remains loopback/private; app OIDC and session grants authorize the owner. Requires a new narrow gateway and trusted ingress contract; current Tailscale-only listener cannot serve this topology as-is. | **$0/month incremental compute** if the existing OCI instance remains eligible for Always Free and has measured CPU/RAM/disk headroom. Reserve an illustrative **$1/month** for a $12/year domain if one is needed. Existing account eligibility, capacity, networking, backup, egress and domain charges are unknown; provider usage is separate. | Lowest migration and recovery burden: existing SQLite, scheduler, repositories, backup and worker stay together. Gateway must stream SSE without buffering; clients reconnect and reconcile from durable reads. One OCI cutover and one ingress rule; rollback by disabling ingress. | Standard HTTPS works on mobile browsers without Tailscale. One origin gives simplest cookies. | Fallback if Vercel same-site custom-domain/auth requirements cannot be met. |
| **2. Vercel Hobby frontend + OCI gateway + private OCI Plane** | Vercel serves static assets only. Browser talks to an authenticated OCI gateway on an exact API origin; the Plane API stays private. Use sibling custom subdomains under one registrable domain, exact credentialed CORS and host-only API cookies. Do not use a Vercel rewrite/function as an auth gateway. The current Tailscale-only listener cannot serve the public API origin as-is. | Vercel Hobby **$0/month** for personal, non-commercial use within plan limits. OCI gateway compute is **$0/month incremental** only if the existing instance remains eligible for Always Free and has measured headroom. Domain/egress/backup and any non-free OCI use are additional and account-specific. | Adds two origins, exact CORS/preflight, same-site cookie handling, fixed OIDC login return, CSRF and credentialed SSE/reconnect tests. Gateway plus Plane stay on OCI; SQLite, scheduler, repos and provider state do not move. Roll back the Vercel frontend and OCI ingress independently. | Good static delivery and mobile HTTPS. Same-site custom domains avoid third-party-cookie dependence; Vercel's default vercel.app URL is not the production auth origin. | **Recommend**, if a same-site custom domain is available and browser/CORS/SSE gates pass. |
| **3. Railway Web/API gateway + private OCI execution worker** | A public Railway gateway needs an authenticated outbound OCI worker channel. Railway private networking does not join OCI. The worker must validate scoped dispatches and return authenticated receipts; public gateway never gets provider secrets. | Railway Hobby **$5/month minimum** including $5 usage. Example gateway budget: 0.5 GB RAM × $10/GB-month + 0.1 vCPU × $20/vCPU-month + 2 GB volume × $0.15/GB-month + 5 GB egress × $0.05/GB = **$7.55/month total usage/bill**, excluding taxes, provider usage and OCI. Measure before relying on this model. | Highest engineering burden: worker registration, leases/fencing, idempotency, dispatch receipts, approvals, cancellation, reconnect/recovery, version compatibility and a durable control-plane state boundary. Do not share SQLite over a network or run a second scheduler. | Mobile HTTPS is straightforward after auth. Rollback requires stopping dispatch and preserving/reconciling cross-host state. | Defer to a later availability/scaling requirement; disproportionate for one owner. |

Pricing and platform references checked 2026-12-07: [OCI Always Free resources](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm), [Vercel Hobby plan and limits](https://vercel.com/docs/plans/hobby), [Vercel Hobby personal-use terms](https://vercel.com/docs/limits/fair-use-guidelines), [Vercel custom domains](https://vercel.com/docs/domains/working-with-domains/add-a-domain), [Vercel pricing](https://vercel.com/pricing), [Railway pricing](https://railway.com/pricing), [Railway resource rates and included usage](https://docs.railway.com/pricing/plans). Pocketknife has a [Vite SPA configuration](https://github.com/osovlanski/pocketknife/blob/main/frontend/vercel.json), a [Railway Docker service configuration](https://github.com/osovlanski/pocketknife/blob/main/backend/railway.json) and a [two-provider setup guide](https://github.com/osovlanski/pocketknife/blob/main/CLOUD_SETUP.md). These are repository configuration and documentation, not proof that account deployments are currently active or that Agentic OS can copy them unchanged. Cloudflare documents Tunnel as available on all plans and as an outbound-only encrypted connection, but no Cloudflare product is selected by this ADR: [Tunnel overview](https://developers.cloudflare.com/tunnel/), [published applications](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/routing-to-tunnel/). Cost estimates are planning assumptions, not quotes. They exclude taxes, domain renewal variability, backup/object storage, OCI non-free usage, monitoring, provider/model spend and implementation labor. Set a hard monthly infrastructure budget before any paid resource is created.

## Security design and threat model

| Threat | V1 control and evidence required |
| --- | --- |
| Internet caller reaches the Plane or guesses its address | Plane listener remains loopback/private; ingress routes only to the gateway. Verify externally that the Plane port is unreachable and that gateway routes have no generic proxy path. No public bind, port-forward or Funnel. |
| Spoofed identity or forwarding headers | Gateway validates an actual OIDC code flow and exact configured (issuer, subject) owner pin. Never trust email, arbitrary identity headers or first-login enrollment. Ingress strips incoming forwarding/auth headers and sets a fixed canonical authority/protocol contract. API validates a configured ingress peer and canonical origin; direct-origin bypass fails closed. |
| Stolen/abused browser session | Opaque random HttpOnly, Secure, host-only cookie; SameSite policy justified by actual origin topology; server-side hash, absolute and idle expiry, logout/revoke, restart policy and rotation. No bearer in localStorage, URL, query, SSE URL or browser bundle. Re-authenticate for session renewal. |
| CSRF, CORS or hostile origin | Unsafe cookie-authenticated methods require exact canonical Origin plus session-bound CSRF token. Reject absent, null, sibling, preview and mismatched scheme/port origins. For Vercel, allow only the configured https://app.<owned-domain> origin with credentials; use an API-host-only Secure/HttpOnly cookie and test browser acceptance for same-site sibling subdomains. Test preflight and SSE/error responses; never wildcard. A default vercel.app frontend is not an acceptable authenticated production origin if the browser treats the API cookie as third-party. |
| Authorization confusion or IDOR | Gateway has a route/method allowlist and checks owner, workspace, task/child membership, state and capability on every request, including history, SSE, reconnect, approvals and cancellation. UI visibility is not authorization. The gateway uses a dedicated least-privilege service credential and never forwards browser authorization headers. |
| Accidental approval or duplicate execution | Approval remains explicit, bound to current pending request/task/version, and requires a deliberate user action. Start/create use idempotency; SSE reconnect reattaches to the same task/run and never issues a second start. No public schedule/autopilot control in V1. |
| SSE data leak or resource exhaustion | Authenticate/authorize before opening headers and on reconnect. No data-bearing stream bearer URL. Bound concurrent streams, lifetime, event/read budgets and payload sizes; heartbeat only if supported; disable proxy buffering. Reconnect uses the same task/run and fetches durable event/state reads. Existing stream has no durable cursor journal, so do not promise exactly-once replay. |
| Login, polling or task flood raises cost or starves the plane | Rate-limit login, reads, writes, task starts, concurrent streams and payload size per session and instance; add a global kill switch for new starts. Record budget use. Establish CPU/memory/disk headroom on OCI before gateway launch. |
| Compromised gateway steals execution authority | Separate service user, root-owned secret/config, file mode 0600, narrow capabilities and network scope, no provider credential paths mounted into gateway, no shell/process access. Rotate/revoke the dedicated credential independently. Gateway can call only the minimum routes needed for the daily-driver workflow. |
| Logs expose secrets or sensitive task contents | Structured redacted audit events: timestamp, pseudonymous owner/session ID, task/run ID, operation, allow/deny reason and result. Never log cookies, codes, state, CSRF values, tokens, auth headers, provider transcripts or login URLs. Define retention and protect read access. |
| OCI outage, disk loss or bad release | Preserve existing backup/restore design and one scheduler. A public UI must display Plane unavailable without replaying a command. Verify recent backup and a separate restore drill before launch; this ADR does not change or run Stage 4/G15 jobs. |

### Authentication and authorization contract

- Use the existing OIDC package and owner-pin model only if it can be hosted at the canonical API origin without weakening the Tailscale-only proxy contract. For the recommended split-origin topology, use a fixed login/callback on api.<owned-domain> and return only to the configured Vercel app origin; never accept a caller-provided return URL. Otherwise implement a separate reviewed gateway login. The identity provider proves the browser owner; the app's owner pin authorizes exactly one issuer/subject/workspace.
- Sessions are opaque, server-side, revocable and bounded. Suggested initial policy: 12-hour absolute and 30-minute idle expiry, with real user interaction (not polling or SSE) as the only idle refresh. The owner must choose whether a sensitive command requires fresh login/MFA.
- All browser API operations are read-only by default. Expose only the personally required task intake, routing preview, start, status/events, explicit approval response and cancel operations. Route preview records a routing decision, so authorize it as a write with the dedicated `tasks.route` grant. Confirm each route against the implementation's auth metadata before release. Require explicit per-operation authorization, not just a session cookie.
- Keep the Plane's local CLI credential and gateway service credential separate. The service credential is stored only on OCI and limited to the allowlisted operations. Never turn a browser session into a provider credential or operator identity.
- Enforce input/body limits, exact host/protocol checks, no-store on authenticated data, CSP/frame/referrer protections, bounded login and API budgets, and security event logging. Fail closed when OIDC, session storage, limiter storage, clock, ingress identity or the internal Plane call fails.

## Implementation and rollout gates

No live endpoint, DNS change, cloud resource, OAuth client, tunnel token or production config change is authorized by this ADR. PR #352 is merged and remains the private Mobile Web path; preserve its Tailscale-only contract. G15 and Stage 4 operational verification remain separate gates. Prototype changes belong in their own worktree and do not touch the production OCI Plane.

### Stages

1. **Freeze the boundary — complete:** #352 is merged; #370 provides dedicated approval/cancel grants and #371 provides route-preview authorization. Keep G15 and Stage 4 operational verification under their existing owners. Inventory the new public gateway separately from the private Tailscale listener.
2. **Local fake-only prototype — in progress:** `apps/gateway-poc` uses a temporary workspace/DB, fake provider and local fake OIDC issuer. Its integration test proves owner pinning, route allowlist, create/start, explicit approval, SSE disconnect/reconnect on one task/run, unauthorized and forged-identity rejection, CSRF rejection, audit redaction and CLI `task show` parity. No production database, credentials or listener are used. Browser viewport verification remains a later gate.
3. **Security review and deployment rehearsal:** hostile Origin/CSRF, spoofed proxy headers, direct-origin bypass, wrong issuer/subject, expired/revoked session, replayed approval, out-of-workspace IDs, rate limits, stream caps, gateway credential scope, redaction and failure behavior. Rehearse release/rollback against a disposable OCI-like host/DB. Confirm the runtime can stream SSE and serve Web assets under the intended ingress.
4. **Operator approval and canary:** only after all gates pass, ask for approval before changing DNS, enabling public ingress or creating production credentials. Vercel Hobby remains subject to personal/non-commercial eligibility and usage limits; no Railway service is needed for this V1 path. Start read-only for the owner, then enable explicit task writes after read/auth evidence. Keep provider, scheduler, backup, heartbeat and Plane process config unchanged unless a separately reviewed change requires it.
5. **Daily-driver acceptance:** follow the seven-day plan below. Keep the public ingress disabled if a gate fails. Do not merge or cut over automatically.

### Rollback

1. Disable the public ingress route first (or revoke the tunnel/edge route). Confirm the public host no longer resolves to a reachable app. This does not stop a task already running on OCI.
2. Revoke all gateway browser sessions and the gateway-to-Plane service credential. If gateway auth is integrated into Plane remote auth, use its local operator revoke-all path through the local CLI/credential, not the public browser.
3. Stop the gateway service. Leave the production Plane, scheduler, backup and heartbeat services running. Do not stop the Plane to roll back static Web assets.
4. If a gateway deployment changed a separate gateway DB/schema, restore only from its tested backup. Do not restore or roll back the production Plane SQLite DB for an ingress-only release.
5. Restore the prior gateway artifact/config and verify local CLI task readback, a no-auth public rejection, no public access to the Plane listener, and no second scheduler/worker. Preserve redacted audit records for incident review.

## Personal Daily Driver V1 release checklist

### Required V1 capabilities

- [ ] Vercel serves the static frontend on the approved custom app hostname; the OCI gateway has its own same-site API hostname; public HTTPS works from desktop and phone without Tailscale.
- [ ] Exact single-owner OIDC pin; session expiry, logout, revoke and recovery behavior are proven.
- [ ] Public gateway allowlist and per-operation authorization cover every exposed route; the Plane remains private and the gateway uses a scoped service identity.
- [ ] Create, preview route, start fake and real tasks, observe progress/history, explicitly approve, cancel, and read results. A retry/reconnect never duplicates a run.
- [ ] Authenticated SSE opens and reconnects; durable reads restore the same task/run state after a dropped stream. Current implementation has no durable stream cursor journal: describe this limit honestly.
- [ ] Mobile layout works at phone viewport without horizontal scrolling for mission tasks, approval and result review.
- [ ] CLI remains supported and can read back the same task/run/result; no Web-only ownership of task state.
- [ ] Provider secrets stay on OCI; logs redact secrets; rate limits, resource budgets, monitoring and emergency ingress disable are documented.

### Operational verification gates

- [ ] G15 and Stage 4 operational verification are closed by their owners; this work does not alter their timers, backups, heartbeat or dispatcher.
- [ ] Recent backup is verified and a separately approved restore drill confirms data recovery and no double scheduler.
- [ ] OCI CPU/RAM/disk/SQLite WAL and network headroom measured under a representative fake workload and a limited real workload.
- [ ] Deployment, service health, logs, alerting, TLS renewal, domain renewal, credential rotation and rollback rehearsal have named commands/owners.
- [ ] One copy of the production Plane owns the database and scheduler at all times; no Railway worker or second Plane is started.

### Security gates

- [ ] No Plane listener, SQLite port, SSH, debug route or provider endpoint is publicly reachable; only the ingress-to-gateway path is open.
- [ ] Login/CSRF/Origin/session/expiry/revocation tests pass on real browser contexts and the intended production ingress.
- [ ] Spoofed Host, Forwarded, X-Forwarded-*, Cloudflare/Tailscale identity, Cookie, Authorization and SSE resume inputs fail closed.
- [ ] Authorization is checked for list, detail, nested event/session/approval, stream, reconnect, every write and unknown resource IDs.
- [ ] Approval action is explicit and audited; no UI/agent or gateway path bypasses task approval policy.
- [ ] Secret storage, log redaction, retention, rate limits, service-credential rotation and kill switch are reviewed.

### Deferred V2

Multi-user accounts, tenant/workspace management, team RBAC, public self-service registration, billing, collaboration, organization SSO, multi-region HA, mobile native/offline client, multi-worker execution, remote SQLite, provider credential brokerage, arbitrary schedule/autopilot controls, durable event-journal cursors/exactly-once semantics and Railway execution migration. Public Vercel split-origin deployment is selected for V1 but remains gated on custom-domain ownership, browser/CORS/SSE verification and explicit deployment approval.

## Seven-day acceptance plan

Start this plan only after deployment gates pass and the owner explicitly approves a limited canary. Record the date, release SHA, task IDs, ingress uptime and infrastructure/provider costs each day. Use low-risk real tasks with scoped repositories; require approval for any task that requests tool use or writes. Do not use production credentials in prototype runs.

| Day | Exercise | Pass criteria |
| --- | --- | --- |
| 1 — Access and read-only | Sign in/out from desktop and phone; open task history; check unauthorized and expired-session behavior. | 100% unauthorized requests rejected; no Plane port reachable publicly; 10 page/API reads with no 5xx; phone has no horizontal overflow. |
| 2 — Real task intake | Create and start two low-risk real tasks; compare route preview with CLI and read results back using aos task show. | Exactly 2 tasks and 2 runs; both task IDs/results match CLI; no unapproved write; gateway adds no hidden retry. |
| 3 — Approval | Run two tasks that request an approval; inspect request details, approve one and deny one. | Each approval decision occurs once and is reflected in UI and CLI; denied task does not proceed past the boundary; audit contains operation/result without secret data. |
| 4 — Mobile and reconnect | From the mobile browser, switch between Wi-Fi and cellular during one active run, reconnect and inspect the same run; approve a pending request. | Same task/run ID before/after; no duplicate starts; progress/history reconcile within 30 seconds after network restoration; approval remains explicit. |
| 5 — Recovery and limits | Exercise session idle/absolute expiry, logout, credential/session revoke, ingress disable/re-enable, SSE cap and rate limit in a disposable test workspace. | Old session fails within 1 request after expiry/revoke; stream closes within 2 seconds of revoke; rate limit returns 429/503 safely; ingress kill switch closes public access within 2 minutes. |
| 6 — Reliability and budget | Use the app across desktop and phone during a full day; run five ordinary tasks. Record uptime, reconnects, CPU/RAM/disk, WAL, backups, errors and cost. | At least 99% app availability during observed owner-use window; no lost tasks/approvals; no unbounded disk/queue growth; hosting remains within the preapproved monthly cap. |
| 7 — Review and continue decision | Read audit and service metrics; compare cost and task success; test rollback readiness without rolling back production. | At least 10 real tasks total, 100% CLI parity, 100% approval accounting, 0 duplicate runs, 0 unauthorized successes, 0 secret leaks, and documented owner go/no-go. Any miss keeps V1 in canary or disables ingress. |

The repeatable synthetic journey runner, machine-readable report and seven-day operator report template live in [`eval/daily-driver-v1/`](../../eval/daily-driver-v1/README.md). Synthetic test status is reported separately from deployed browser/ingress evidence and the seven-day real-use trial. G15 is a separate operational gate and must not be inferred from these local tests.

## Handoff for Development Control Center

**Public Daily Driver V1 is not deployed.** The owner selected incremental OCI compute plus Vercel Hobby ($0 under the stated personal/non-commercial and plan-limit assumptions) for static Web, with the authenticated gateway and private Plane on OCI. Custom-domain placeholders are being used for the prototype; do not register DNS or publish a public deployment without explicit approval. Keep the Plane, database, scheduler and execution workers private on OCI. Use same-site custom app/API subdomains with exact credentialed CORS; do not route API traffic through Vercel Functions.

Read-only connector snapshots on 2026-12-07 confirmed the existing Pocketknife pattern in both accounts: Vercel has a `pocketknife` project with a READY production-target deployment, and Railway has a live `pocketknife` service at its Railway-managed hostname. This confirms that the accounts and deployment integrations are available for reference; it does not confirm the Vercel plan/usage entitlement, domain ownership, or cost headroom. These are separate Pocketknife deployments, not Agentic OS infrastructure. Do not reuse their environment variables, secrets, domains, or services. No cloud resources or settings were changed.

PR #352 is merged as the separate Tailscale-only mobile path; do not expose that listener publicly or trust arbitrary identity headers. PR #370 provides dedicated approval/cancel grants and PR #371 provides route-preview authorization. This worktree implements/tests a local-only gateway prototype plus split-origin frontend API URLs. It has not yet passed real desktop/mobile browser verification, public ingress review, Vercel Hobby entitlement review, owner-domain verification or a disposable-host rollback rehearsal. Keep the real Plane and production config unchanged. G15 and Stage 4 remain operational gates. Costs remain estimates; domain ownership, plan eligibility and OCI capacity/headroom have not been verified.
