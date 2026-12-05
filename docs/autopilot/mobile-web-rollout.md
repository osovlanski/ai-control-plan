# Mobile Web rollout (B3): the private Web link on the OCI box

Owner steps to put the Web UI behind Tailscale Serve so it opens from the owner's phone, signed in
with Google. Design: `docs/adr/remote-auth-design.md` (section A9 is the source of the step order;
A3 and A4 are the header and config contracts). This page changes nothing by itself and **needs
itay's go-ahead before step 6**; nothing in the repo authorizes a live change.

Conventions. Every command runs on the box as the plane user unless it says "tailnet device".
Placeholders, never real values: `<plane dir>` is the workspace directory (it holds
`config.yaml`), `<remote port>` is `api.remote.port` (any free loopback port, not `api.port`),
`<box>.<tailnet>.ts.net` is the box's tailnet name, `<canonicalOrigin>` is
`https://<box>.<tailnet>.ts.net`. Secrets (client secret, owner sub) are typed or pasted on the
box, never written into this repo, a ticket or a chat. The plane runs as
`systemctl --user ... agent-plane-operator` (restore runbook); if you run `pnpm dev` instead,
stop and start that.

What you end up with: one HTTPS origin, reachable only from the owner's tailnet, whose remote
listener (loopback, `<remote port>`) accepts only a Google login that matches the pinned `(iss, sub)`.
The local listener, the CLI bearer and local cookies stay exactly as they are.

Step order matters: the listener starts only after Google discovery answers, so config and secret
must exist before the restart, and Serve points at a port that is already listening.

## 1. Google Web OAuth client

Google Cloud console, APIs & Services, Credentials: create an OAuth client of type **Web
application**.

- Authorized redirect URI, exactly: `<canonicalOrigin>/api/auth/callback`. No trailing slash, no
  extra URIs.
- Authorized JavaScript origins: leave empty.
- Consent screen: External, Testing, with only your own Google account as a test user, scope
  `openid` only.
- Note the client id; download or copy the client secret once.

Verify: the console lists exactly one redirect URI and it matches the string above character for
character. A mismatch shows later as `redirect_uri_mismatch` at Google.

Rollback: delete the OAuth client in the console. Nothing on the box has used it yet.

## 2. Get the owner `sub`, out of band

The pin is the Google account's `sub` (a stable numeric string), never the email. Get it without
involving the plane: sign in to your own account at Google's OAuth 2.0 Playground with scope
`openid`, exchange the code, and read `sub` from the decoded `id_token` payload (any JWT decoder
run locally; do not paste the token into a web tool). `sub` is the same for the same Google
account across clients, so this value is valid for the client from step 1.

Verify: the value is a string of digits, about 21 characters, and you got it from your own
account's token. Record it only in the config of step 4.

Rollback: nothing to undo. Discard the token.

## 3. Client secret file (mode 600)

```sh
umask 077
install -m 600 /dev/null <plane dir>/remote-oidc-client-secret
read -rs S && printf '%s' "$S" > <plane dir>/remote-oidc-client-secret; unset S
```

Verify (the plane refuses to boot otherwise: regular file, owned by the plane user, no group or
other bits):

```sh
stat -c '%a %U %F' <plane dir>/remote-oidc-client-secret      # 600 <plane user> regular file
```

Rollback: `shred -u <plane dir>/remote-oidc-client-secret` (and delete the client in step 1 if you
are abandoning the rollout).

## 4. `api.remote` and `mcp.webOrigin` in `<plane dir>/config.yaml`

Back up first: `cp <plane dir>/config.yaml <plane dir>/config.yaml.pre-b3`.

```yaml
api:
  remote:
    port: <remote port>
    canonicalOrigin: <canonicalOrigin>
    transport: { kind: trusted-proxy, peers: ["127.0.0.1"], tailscaleUserLogin: <owner's tailnet login> }
    identity:
      issuer: https://accounts.google.com
      clientId: <Web OAuth client id from step 1>
      clientSecretFile: <plane dir>/remote-oidc-client-secret
      owner: { issuer: https://accounts.google.com, subject: "<owner sub from step 2>" }
    grants:
      - tasks.read
      - events.read
      - events.stream
      - routing.read
      - sessions.read
      - verification.read
      - approvals.read
      - schedules.read
      - models.read
      - context.read
      - decisions.read
      - commands.write
    limits: { readsPerMinutePerSession: 300 }
mcp:
  webOrigin: <canonicalOrigin>               # same origin, so MCP Web links open the private link
```

Notes.

- Keep the owner subject quoted as a YAML string so the numeric ID is read exactly.
- These explicit grants cover the mission workflow. `tasks.read` covers the mission record.
  `events.read` and `events.stream` cover history, reconnect and live updates. The other
  read grants cover the mission's route, sessions and supporting evidence.
  The owner needs `commands.write` to create, start and approve from the phone. Omit it
  for read-only use. The remote listener always excludes `autopilot.operate` and `usage.write`.
- The authenticated read budget is 300 requests per minute per session for this rollout.
  Mission details fetch several evidence endpoints after navigation, reconnect and state changes.
  The default 120 produced HTTP 429s during the phone flow in the local HTTPS rig. Login, write,
  stream-open and concurrent-stream limits keep their defaults.
- `mcp.webOrigin` must be the same string as `canonicalOrigin`. If `mcp.repos` is already in the
  file (the MCP runbook adds it), keep it; the two keys live in one `mcp:` block.
- Unknown keys anywhere under `api.remote` are an error, and so is a `workspace` label that
  disagrees with the selected workspace.

Verify: there is no separate dry-run command. The plane parses `api.remote` strictly at boot and
lists every problem at once, then refuses to start, for example `api.remote.identity.clientSecretFile
must not be readable by group or others`. Step 5's log check is the verification; re-read the file
once for typos against the block above before restarting.

Rollback: `cp <plane dir>/config.yaml.pre-b3 <plane dir>/config.yaml`, restart (step 5).

## 5. Build Web and restart the plane

From the repository checkout used by the running Plane service, using the repository's pinned
pnpm version, build the static assets **before** restarting:

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm --filter @agent-plane/web build
test -f apps/web/dist/index.html
```

Fastify serves this directory on the remote listener along with `/api`. Both listeners register
static files at boot, so repeat the build and restart for a release that changes Web assets.
The Vite development server is for local development.

```sh
systemctl --user restart agent-plane-operator
journalctl --user -u agent-plane-operator -n 50 --no-pager
```

A restart revokes every remote session (none exist yet) and interrupts any running window: do it
between windows, with `GET /api/autopilot` showing `stopped` or no attempt in flight.

Verify, on the box:

```sh
journalctl --user -u agent-plane-operator --no-pager | grep '"event":"remote_auth".*"action":"listen"'
ss -ltn | grep -E '127.0.0.1:<remote port>\b'                  # listening on loopback only
corepack pnpm aos status --json                                  # existing local CLI credential
```

Until Google discovery answers, nothing listens on `<remote port>` and the log retries every
minute; the local listener serves as usual meanwhile. A bind other than `127.0.0.1` is a bug:
stop and report it.

Rollback: restore `config.yaml.pre-b3` (step 4) and restart. The remote listener disappears and the
local one is unchanged.

## 6. Tailscale Serve (tailnet only, never Funnel) — needs itay's approval

Connect from the owner's user-owned tailnet device. Serve omits identity headers for
traffic originating from tagged devices, so the Plane would reject that traffic. The
client identity must match `transport.tailscaleUserLogin`. MagicDNS and HTTPS certificates
must already be enabled for the tailnet. Check `tailscale serve status` first. If port 443
already serves anything else, stop and coordinate the binding with Itay.
[Tailscale Serve identity headers](https://tailscale.com/docs/features/tailscale-serve)

```sh
sudo tailscale serve --bg --https=443 http://127.0.0.1:<remote port>
```

Verify:

```sh
tailscale serve status        # one https=443 entry proxying to http://127.0.0.1:<remote port>
tailscale funnel status       # must report nothing exposed; Funnel stays off
```

On a tailnet device, open `<canonicalOrigin>/` in the browser and confirm the sign-in screen loads. A 403 before any login
means the header contract (ADR A3) failed; read the `remote_auth` reason codes in the journal.
Confirm these headers hold on this box before relying on it: exactly one `Host` and
`X-Forwarded-Host` equal to the canonical authority, `X-Forwarded-Proto: https`, one
`X-Forwarded-For`, `Tailscale-User-Login` equal to the configured login, no `Forwarded`, no
`Tailscale-Funnel-Request`.

From a device **not** on the tailnet (phone on mobile data with Tailscale off): the name does not
resolve or the connection fails. That is the proof it is private.

Rollback:

```sh
sudo tailscale serve --bg --https=443 off
```

Check that the rollout entry disappeared from `tailscale serve status` and that the phone
can no longer open the link.

## 7. Sign in from the phone

On the phone (Tailscale on), open `<canonicalOrigin>`, sign in with the owner Google account,
then tap **Missions**.

Verify:

- Signing in with a different Google account is refused, even with the same email domain.
- Journal lines for the login carry `event: "remote_auth"` with a pseudonym and a reason code, and
  no cookie, code, state, token or URL.
- Idle for the idle TTL (default 30 minutes) or sign out: the next request needs a new login.

Rollback: sign out in the app, or `systemctl --user restart agent-plane-operator` (every restart
revokes all remote sessions). To remove access entirely, undo steps 6, 5/4, 3 and 1 in that order.

## Rollback in one pass

1. `sudo tailscale serve --bg --https=443 off` if this rollout added the listener.
2. Restore `config.yaml.pre-b3`, `systemctl --user restart agent-plane-operator`
3. `shred -u <plane dir>/remote-oidc-client-secret`
4. Delete the Google OAuth client.

For an immediate access rollback, step 1 alone removes the private link without restarting the Plane.
Coordinate a full rollback between windows because step 2 restarts the process. If rolling back a
release as well, rebuild the previous revision's Web assets before that restart. The SQLite database
needs no rollback for this Web rollout.

## Physical-phone smoke test

With an existing Serve entry, use these checks without restarting services or editing configuration.

1. In a private browser tab on the owner's phone, turn Tailscale on and open the HTTPS URL.
   Confirm the Google sign-in prompt. Sign in, tap **Missions**, open a known task, and tap
   **Mission, routing & traces**. Check that state, route and Activity render without sideways scrolling.
2. Use a prearranged disposable fake-provider workspace for write checks. In **Missions**, enter a
   goal with `[FAKE:APPROVAL]`, tap **Preview routing**, confirm the selected fake, and tap
   **Run recommended** once. Open the mission controls and note the mission ID and progress.
3. While it is waiting for approval, disconnect Tailscale and reconnect with the same browser tab
   open. Confirm the same mission, recorded progress and pending approval. Approve once and confirm
   `COMPLETED` and the final event. If the existing OCI session only has real providers, do the
   read checks and defer this write sequence to an isolated fake workspace.
4. Sign out. Reopen the task link and confirm it requires sign-in. With Tailscale off on cellular
   data, check that the URL is unreachable. Use the normal local `aos task show <task-id> --json`
   to confirm the CLI still sees the same mission.

See [the hosting decision](../adr/agentic-os-deployment.md#next-slice-after-mobile-web) for the
conditions that would justify moving the frontend or Plane.
