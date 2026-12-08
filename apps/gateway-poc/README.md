# Public Web gateway proof of concept

This package is a loopback-only architecture exercise. It is not a production gateway and refuses production mode. It does not configure Vercel, OCI ingress, DNS, TLS, the live Plane, production credentials, scheduler, backups or heartbeat.

## Reproduce the fake-only integration proof

From the repository root, with the pinned Node and pnpm versions:

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm --filter @agent-plane/gateway-poc typecheck
corepack pnpm --filter @agent-plane/gateway-poc test
```

The test creates and removes a temporary SQLite database and Git repository; starts a fake provider Plane and a loopback fake OIDC issuer; and uses a temporary named gateway credential. It proves the exact `(issuer, subject)` owner pin, create and route preview, start, explicit approval, dropping and reopening SSE for the same task/run, unauthenticated and forged-identity rejection, origin/CSRF rejection, redacted operation audit, and the CLI `task show` read path. It makes no external provider or cloud call.

## Deliberate production gaps

- Sessions and login state are in memory, so a gateway restart revokes sessions. No durable session store, cross-process revocation or production cookie `Secure` policy is implemented.
- This POC listens only on loopback HTTP. It does not terminate TLS or define a trusted public ingress, firewall, proxy buffering behavior, or DDoS control.
- The route allowlist is intentionally narrow and does not support every screen in the Web UI. Public deployment requires a reviewed capability map for every UI request.
- Rate limits are process-local; session/activity protection, request budgets and stream lifetime limits need production-grade shared enforcement and monitoring.
- The test does not establish real desktop or phone browser behavior. Test the built Vercel app, browser cookie/CORS rules and mobile viewport against the approved custom-domain placeholders before any deployment.
- Gateway-to-Plane currently uses a fixed loopback URL and a dedicated bearer credential. A production service must store that credential in an owner-only secret file, test rotation/revocation and keep the Plane listener loopback/private.

The static Web build accepts `VITE_API_BASE_URL` for the future API origin. With it unset, current same-origin and private Tailscale behavior continues to use relative URLs. Use an `example.invalid` placeholder for local planning; do not put a real domain or secret in repository configuration.
