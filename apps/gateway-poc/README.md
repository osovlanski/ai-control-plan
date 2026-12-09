# Public Web gateway proof of concept

The original Gateway POC is a loopback-only architecture exercise and refuses production mode. See Phase 2B below for the stateless Unix-socket Gateway.

## Reproduce the fake-only integration proof

From the repository root, with the pinned Node and pnpm versions:

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm --filter @agent-plane/gateway-poc typecheck
corepack pnpm --filter @agent-plane/gateway-poc test
```

The test creates and removes a temporary SQLite database and Git repository; starts a fake provider Plane and a loopback fake OIDC issuer; and uses a temporary named gateway credential. It proves the exact `(issuer, subject)` owner pin, create and route preview, start, explicit approval, dropping and reopening SSE for the same task/run, unauthenticated and forged-identity rejection, origin/CSRF rejection, redacted operation audit, and the CLI `task show` read path. It makes no external provider or cloud call.

## Legacy POC limitations

- Sessions and login state are in memory, so a gateway restart revokes sessions. No durable session store, cross-process revocation or production cookie `Secure` policy is implemented.
- This POC listens only on loopback HTTP. It does not terminate TLS or define a trusted public ingress, firewall, proxy buffering behavior, or DDoS control.
- The route allowlist is intentionally narrow and does not support every screen in the Web UI. Public deployment requires a reviewed capability map for every UI request.
- Rate limits are process-local; session/activity protection, request budgets and stream lifetime limits need production-grade shared enforcement and monitoring.
- The test does not establish real desktop or phone browser behavior. Test the built Vercel app, browser cookie/CORS rules and mobile viewport against the approved custom-domain placeholders before any deployment.
- The original POC uses a fixed loopback URL with a temporary fake bearer credential. Phase 2B uses the public Plane Unix socket.

The static Web build accepts `VITE_API_BASE_URL` for the future API origin. With it unset, current same-origin and private Tailscale behavior continues to use relative URLs. Use an `example.invalid` placeholder for local planning; do not put a real domain or secret in repository configuration.

## Phase 2B stateless Public Gateway

Run the Phase 2B entry point from the repository root with the workspace dependencies
installed. The variables contain public identifiers and local paths.

```sh
export ACP_PUBLIC_GATEWAY_SOCKET=/run/example-gateway/ingress.sock
export ACP_PUBLIC_GATEWAY_INGRESS_GID=12345
export ACP_PUBLIC_PLANE_SOCKET=/run/example-plane-public/plane.sock
export ACP_PUBLIC_PLANE_UID=12346
export ACP_PUBLIC_PLANE_GID=12347
export ACP_PUBLIC_API_ORIGIN=https://api.example.invalid
export ACP_PUBLIC_WEB_ORIGIN=https://app.example.invalid
export ACP_PUBLIC_OIDC_AUTHORIZE_URL=https://issuer.example.invalid/authorize
export ACP_PUBLIC_OIDC_CLIENT_ID=public-client-id
pnpm --filter @agent-plane/api exec tsx ../gateway-poc/src/public-main.ts
```

Match the origins and public OIDC client ID to the Plane's `api.publicRemote` configuration.
Set the Plane UID to the Plane service account and the Plane GID to its configured
`api.publicRemote.transport.groupId`. The Gateway checks both IDs on the Plane directory
and socket before each relay. Pin the authorization endpoint to the absolute URL advertised by the configured issuer.
Use `NODE_ENV=development` for a loopback HTTP fake authorization endpoint.
The Gateway contacts the Plane over its public Unix socket. OIDC discovery and token exchange,
session state, workspace grants, Origin enforcement and CSRF validation remain in the Plane.
The legacy loopback POC has a separate entry point and fake-only setup.

### Ingress contract

The ingress terminates HTTPS on the exact configured API authority and connects to the
Gateway's dedicated filesystem Unix socket over HTTP/1.1. The Gateway account owns the
precreated directory in mode `0750` with the dedicated ingress group. Both services
require Linux with `/proc/self/fd`, `setfacl` from the `acl` package on the service PATH, and POSIX default ACL and hard-link support on the socket filesystem.
Each binds at mode `0600` in a private staging directory and publishes the socket
only after checking its owner, group and mode `0660`. Process umasks are untouched.
A preexisting entry blocks publication. The Plane socket belongs in a separate
protected directory using the Plane's gateway group as described in the
[remote-auth ADR](../../docs/adr/remote-auth-design.md#colocated-oci-gateway-transport).

The ingress must remove every client copy of `X-Acp-Ingress-Client-Ip`, forwarding and
identity headers, and Authorization. Send exactly one `Host` with the configured authority
and one `X-Acp-Ingress-Client-Ip` containing the actual TLS connection's peer IP. This
field is a rate-limit signal and can be asserted by any account with ingress socket access.
The Gateway rejects duplicates and reconstructs the Plane hop's `Host`, `X-Forwarded-Host`,
`X-Forwarded-Proto: https` and `X-Forwarded-For` from trusted inputs. Other browser headers
are discarded unless explicitly reviewed. Preserve raw request targets at ingress and reject
ambiguous framing before relaying. The accepted requests have zero body bytes and use either
no Content-Length or the literal `Content-Length: 0`.

| Method | Exact path | Forwarded browser input |
| --- | --- | --- |
| GET | `/api/auth/login` | Optional Plane cookies, exact Web Origin and browser Fetch Metadata |
| GET | `/api/auth/callback` | The same headers plus an OIDC query with one state and either one code or one error. Known provider fields are checked individually |
| GET | `/api/auth/session`, `/api/workspace` | Optional Plane cookies, exact Web Origin and browser Fetch Metadata |
| POST | `/api/auth/activity`, `/api/auth/logout` | Same headers plus the Plane CSRF token |
| GET | `/api/tasks`, `/api/tasks/:id`, `/api/tasks/:id/routing`, `/api/sessions/:id/verification` | Public session cookie, exact Web Origin or same-origin Fetch Metadata, and the Plane grant for the route |
| OPTIONS | `/api/auth/session`, `/api/workspace`, `/api/auth/activity`, `/api/auth/logout`, and the four mission reads | Exact Web Origin, the matching request method and `x-csrf-token` on POST preflights |

Only the callback accepts a query string. The two recognized input cookies are
`__Host-acp_login` and `__Host-acp_remote_session`. The Gateway narrows the Plane's
preflight response to the requested route and accepts redirects only to the pinned OIDC
authorization request and the exact Web root. Cookie forwarding is limited to the Plane's
secure host-only login transaction (Lax), session (Strict) and matching clears. Responses
are validated before delivery and capped at 64 KiB. Client input and upstream errors do
not appear in Gateway logs. The ingress must also omit auth parameters and credentials
from its logs.

The implementation allows one exchange per ingress connection, caps simultaneous
connections at 64, and applies a 10-second upstream deadline and a 5-second shutdown
drain. The Plane and Gateway enforce bounded read admission. See the
[Phase 2C.1 matrix](../../docs/security/public-web-gateway-readiness.md#phase-2c1-development-read-matrix)
for grants, response fields and client dependencies. Public task mutations and SSE are deferred.

### Reproduce the development acceptance

```sh
pnpm install --frozen-lockfile
pnpm --filter @agent-plane/gateway-poc exec vitest run test/public-gateway.test.ts
pnpm --filter @agent-plane/api exec vitest run test/public-remote-auth.test.ts test/remote-auth.test.ts test/remote-workspace-projection.test.ts
pnpm --filter @agent-plane/cli test
pnpm typecheck && pnpm lint && pnpm test
```

The focused tests use temporary SQLite and socket paths, a fake loopback OIDC issuer,
fake credentials, and the real Gateway and Plane HTTP listeners. They include a standalone
process test for redaction and SIGTERM. The permission tests exercise a permissive umask,
an injected ownership initialization failure, an occupied path and mismatched Plane identity.
Precreate each socket directory in mode `0750`. Disposable-host acceptance still covers
separate accounts, process confinement, TCP denial and socket-access withdrawal. Load acceptance, live IdP/browser and deployed ingress behavior,
and rollback on a deployment host remain future gates.
