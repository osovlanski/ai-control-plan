# Public Web Gateway readiness

## Status as of 2026-12-09

| Area | Status | Evidence |
|---|---|---|
| Read-only implementation | **Merged through Phase 2C.1b** | [#398] adds the public Plane Unix listener and separate session audience. [#399] adds the bearer-free Gateway. [#400] hardens socket publication and peer ownership checks. [#401] adds the scoped mission reads, and [#403] adds the opt-in public Web client. |
| Isolated application evidence | **PASS for the existing fake-OIDC path** | [#403] recorded six Chromium cases with split HTTPS origins, temporary SQLite and both real Unix sockets. [Browser request capture](evidence/public-read-only/network.json) and desktop/phone screenshots are committed. The fixtures run without the intended service-account and systemd boundaries. |
| Disposable Linux host acceptance | **BLOCKED pending the shared host rehearsal** | The checks below need distinct service identities and effective Linux confinement. Real IdP, ingress TLS renewal, access withdrawal, rollback and host capacity need receipts from that rehearsal. |
| Live operational readiness | **FAIL** | G15, G17 and G18 retain their passes. [#407] and [#408] supply isolated G1 and G3 evidence. The live OCI Plane observed in [#410] was at `1f675a4`, before the #408 recovery fix. Effective agent egress isolation and narrow operator sudo were absent, and the newest verified backup predated G15. |

Reviewed `origin/main` at `63c61c0` and PRs #403–#412. [#404] and [#405]
record the second G15 run with the stock acceptance gates, and [#406] reconciles
the matrix and queue. [#409] supplies a proposed hardening configuration with
isolated validation. [#410] tracks the live operational blockers, [#411] tracks
notifier readiness, and [#412] tracks acceptance capacity. The notifier's local
fixture passed, with live activation and delivery still pending. The second G15
run passed its gates, with representative capacity still pending. Keep unattended
windows closed.
Claude owns operational recovery, all Stage 4 host changes, and the disposable-host
provisioning. Codex owns the Gateway acceptance checklist and review of its receipts.

No Phase 2C.2a implementation was found in the reviewed main history, open PRs,
advertised Gateway branches, or visible local Gateway worktrees. Treat its
implementation as held and check again at handoff. The older route-capability
branch covers the narrow Plane grant and has no public write route. The next slice
is the read-only host rehearsal. This page records readiness and grants no canary
or deployment approval.

## Transport and evidence

The [colocated transport ADR](../adr/remote-auth-design.md#colocated-oci-gateway-transport)
defines the trust contract. The target uses static Web at `https://app.example.invalid`
and a single TLS ingress at `https://api.example.invalid`, with two restricted Unix
sockets from ingress to Gateway to Plane. The Plane owns OIDC, sessions, workspace
membership, CSRF and grants. The Gateway validates the HTTP contract and response
projections. Private Tailscale and the local CLI retain their own trust paths.

Use the [stateless Gateway entry point](../../apps/gateway-poc/README.md#phase-2b-stateless-public-gateway).
[#373] remains a fake-only loopback prototype. Its bearer, in-memory auth, task writes
and SSE belong to that prototype. The sibling-origin [#393] evidence exercises the
private remote-auth listener, including its SSE behavior. For the public read-only
flow, use [#403] and the public-audience suites.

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
| Web mission list and board | `/api/workspace`, `/api/tasks`, assistants, cooldowns, task detail and task sessions | Aliases and projected list/detail are available. The public mode uses the mission register with the projected fields. The private board uses richer task data. |
| Web mission inspection | Task detail, routing, sessions, individual session detail, events/SSE, checkpoints, handoffs, comparison, context, composition, provenance and task links | Projected task detail, routing and verification are available. Public mission detail uses these projections. Private inspection panels rely on additional routes and private response shapes. |
| Spotlight | Static destination search. Selecting a destination mounts its usual screen | No Spotlight endpoint. Destination screens retain their existing dependencies. |
| Command Shell | The board's list feeds `:status`, `:task ls` and `:inbox`. `:task show` and inspection tabs use selected-task snapshots, task/session detail, approvals, events, verification, context, composition budget and checkpoints | The public mission client uses the projected reads. Command Shell remains outside the public surface. |

### Phase 2C.1b Web mode

Set `VITE_WEB_MODE=public-read-only` and `VITE_API_BASE_URL=https://api.example.invalid` at Web build time. The second value must be the exact HTTPS Gateway origin. The public client uses the existing mission navigation, register rows and Spotlight, with projected mission metadata, routing and verification. Its reads run on navigation or explicit retry. Session activity uses the reviewed auth operation on real input, and the browser clears mission data when the session expires.

A session with `routing.read` alone can open a known mission link. Discovering missions and their verification session IDs requires `tasks.read`. A session with only `verification.read` has no way to discover a verification session ID through the public Web. The split-origin Gateway does not expose the `Retry-After` response header to browser JavaScript, so the UI shows a wait-and-retry message when it receives a 429.

Run the Chromium scenario on Linux with `pnpm --filter @agent-plane/web test:e2e public-read-only.spec.ts`. It builds the public Web, uses temporary persistence and fake OIDC, and serves test HTTPS sibling origins. The API TLS fixture forwards to the real Gateway Unix socket, which connects to the real Plane Unix socket. Playwright attaches viewport screenshots and an allowlist-checked capture of request methods, paths and statuses.

## Disposable host acceptance for read-only

Use the same disposable Linux host Claude is preparing. Before scheduling, confirm
the host handoff, artifact and configuration digests, kernel/filesystem/systemd
versions, test origin pair and who will collect each receipt. Schedule the Gateway
run separately from the [#412] full-gate capacity experiment so each has attributable
measurements. If the host is unavailable or its service confinement cannot be reproduced, leave the
affected checks blocked. Use a temporary Plane home, SQLite DB, repo and fake provider,
with closed unattended windows. Test with fake OIDC first, then use an isolated client
at the approved IdP and controlled sibling test origins for the IdP-specific receipt.

Reuse these checks on the pinned revision before the host drive.

| Existing evidence | Focused command |
|---|---|
| Public Plane socket, startup failures, real entry point, cross-audience auth/CSRF/revocation | `pnpm --filter @agent-plane/api exec vitest run test/public-remote-auth.test.ts` |
| Gateway wire contract, projections, grants, churn, limits, shutdown and restart | `pnpm --filter @agent-plane/gateway-poc exec vitest run test/public-gateway.test.ts` |
| Public Web desktop/phone, grants, logout and expiry, 429 and Plane loss | `pnpm --filter @agent-plane/web test:e2e public-read-only.spec.ts` |
| Private transport and local named-key compatibility | `pnpm --filter @agent-plane/api exec vitest run test/remote-auth.test.ts test/mcp-api-grants.test.ts test/remote-workspace-projection.test.ts` |

The focused workstation run on `63c61c0` passed 17 Gateway tests, 57 Plane tests
across the four API files, and all six Chromium cases.

Run the following checks with the actual disposable service units and ingress.
Record one outcome and the observed result per row. Include a working positive
control for each denial so a missing listener or fixture cannot satisfy the row.
Use `stat` and `getfacl` on both runtime directory trees and sockets, effective
unit properties and process status for identities and confinement, and a listener
inventory from the host and the Gateway namespace. Keep summaries of connection
and file-access outcomes. Exclude cookie values, OIDC codes, secrets, full environment
dumps and provider data from the handoff.

| Check | Required observation |
|---|---|
| Unix socket access | Run ingress, Gateway and Plane as distinct non-login accounts. Capture effective UID/GID, supplementary groups, directory ancestry, modes and ACLs. The Plane owns its directory at `0750` and socket at `0660` with a dedicated Gateway-connect group. The Gateway owns a separate directory and socket with the same modes and an ingress-connect group. Ingress can connect to Gateway, Gateway can connect to Plane, ingress cannot connect directly to Plane, and an unrelated account can connect to neither. Neither peer can replace the socket or modify its owner's directory. Test file access as the effective identities. Only Plane can read the OIDC secret and Plane data, and only ingress can read the TLS key. |
| Socket publication | Run with `setfacl` from the Linux `acl` package on both service PATHs. On each actual runtime filesystem, verify a private `0700` staging directory, effective POSIX default ACL, a socket created at `0600` with a permissive umask, and a bind through the process's `/proc/self/fd`. Verify same-filesystem hard-link publication of the checked inode at `0660`, no overwrite of an occupied path and cleanup after shutdown. For each missing prerequisite, exercise controlled startup failure in the disposable fixture and verify no usable socket was published. Reuse the [shared socket helper](../../packages/core/src/protected-unix-listener.ts) and its existing startup regressions. |
| Kernel isolation | Capture the Gateway service's effective AF_UNIX-only restriction, private network namespace, no new privileges, empty capability bounding set, mounted paths and inherited descriptors. Probe from inside the same unit policy and account. The real privileged local API and private remote TCP endpoints must be live and reachable by a trusted positive control while the Gateway cannot connect over IPv4 or IPv6. Verify that the Gateway cannot reach alternate host Unix sockets or use inherited TCP descriptors. From the isolated external test client, verify only the test ingress is reachable. |
| Ingress and browser | Verify exact authority, TLS and canonical client IP from the actual ingress peer. Test that client-supplied ingress IP, forwarding, identity and Authorization headers cannot affect the relayed request and that ambiguous input is refused. Use the #403 request allowlist and screenshots as the baseline. Check owner pin, wrong owner, transaction replay, cookie flags (Secure, HttpOnly, host-only, session Strict and login transaction Lax), exact CORS/CSRF, per-route grants, idle/absolute expiry and private/public audience separation. Confirm task writes, approvals, commands, event history and SSE are refused at both the Gateway and public Plane socket. Record only methods, paths without query, status and outcomes. |
| Revocation and access withdrawal | First prove a Gateway restart alone preserves a valid Plane browser session. Confirm logout revokes its session, then use the local operator `POST /api/auth/public-remote/revoke-all` to reject saved public sessions while a private control session still works. Verify public callers cannot invoke that endpoint. Hold one bounded exchange open, disable ingress, stop the Gateway, verify outstanding exchanges terminate, remove Gateway's Plane-connect access and ingress's Gateway-connect access, and start fresh probe processes with the changed groups. Confirm both denied reconnects against live socket owners before restoring test access. |
| Rollback | Disable test ingress first and verify external unreachability. Revoke public sessions locally, stop only the Gateway and restore the prior Gateway artifact/config. Re-enable only the isolated test ingress for readback and verify stale sessions fail and fresh login works. Record local CLI readback of the same fixture task/run, preserved SQLite integrity and scheduler/Plane process continuity. Exercise ingress TLS renewal/reload and rollback, plus isolated OIDC secret rotation as a separate exercise. Plane restart for secret rotation invalidates both audiences and is outside the Gateway-only rollback. |
| Resource limits | Verify zero request body bytes, 16 KiB Gateway header cap, 64 simultaneous Gateway connections, one exchange per connection, 64 KiB response cap, 10-second upstream deadline and 5-second shutdown drain. Drive the fixed-minute read limits at both hops (480 global and 180/IP), the Gateway candidate-cookie cap (120/minute), and the Plane authenticated read cap (120/minute by default). Confirm 429 and `Retry-After`, cleanup after pressure and no idle renewal from reads. Plane login/callback share persistent per-address and instance caps (10 and 30/minute by default, 100 pending logins). Record the reviewed ingress limits and test cap, restart and failure behavior. |
| Idle and bounded load | Capture a no-Gateway baseline and a quiescent Gateway/ingress run on the same Plane data, with matching 15-minute measurement windows after startup settles. Record per-service cgroup CPU, RSS/peak memory, open FDs/connections, request count, disk/log/WAL growth and host CPU/memory/I/O pressure. An idle Web tab should issue no mission polling or synthetic activity. Repeat with normal reads and bounded concurrency, stalled input and invalid-cookie churn, then confirm resource recovery. Before the drive, record the owner-reviewed absolute resource ceilings, maximum acceptable idle deltas and minimum host reserve. Compare measured peaks and idle deltas against those numbers. Missing budgets or measurements leave capacity open. |

Keep the stock acceptance suite and its deadlines intact. [#412] recorded only
51 seconds of margin on the 45-minute `pnpm test` limit under host contention.
Use that run as capacity context. It supplies neither a Gateway idle baseline nor
a deterministic defect reproduction. [#403] reported local deadline failures with
passing focused reruns and passing CI. Attribute a test defect only after reproducing
the same failure at a pinned SHA with an exact command, environment and failure
output, then isolating the failing assertion or harness behavior. Record package,
browser and host prerequisites separately.

## Prerequisites for resuming public mutations and SSE

1. **Close the read-only rehearsal on one pinned release.** Attach passing receipts
   for every row above, including the isolated IdP and the signed-off resource
   ceilings. Preserve the existing public read matrix and prove private CLI and
   Tailscale compatibility. Review any contract change independently.
2. **Obtain the owner decision on operational readiness and scope.** Claude supplies
   evidence of a deployed revision containing #408, live scope termination and
   recovery, effective agent egress and narrow sudo after any rollback timer expires,
   and current encrypted off-host backup and verified restore/reconciliation. Review
   remaining Stage 4 experiments through [#410], with G1/G3 isolated evidence retained
   and G15/G17/G18 passes preserved. Record the operating/alerting decision from
   [#411] and representative capacity evidence from [#412]. Keep unattended windows
   closed until the owner approves their scope independently. Recheck for parallel
   Phase 2C.2a work and obtain approval for the exact first write or stream operations
   before implementation resumes.
3. **Review each mutation before enabling it.** Define exact method, path, body,
   Origin, CSRF, public grant, published-repository/task binding, response projection
   and audit fields at both hops. The V1 design candidates are `POST /api/tasks`
   with `tasks.create` for alias-only creation, and `POST /api/tasks/:id/{route,start,input,cancel}`
   with `tasks.route`, `tasks.start`, `approvals.respond` and `tasks.cancel`, respectively.
   Route records a decision and input responds to a pending approval. Exercise
   allowed and denied grants, wrong task/repo and stale or replayed approvals. Prove
   idempotent start through retries and restart, authoritative Plane budgets and
   active-run accounting, and fail-closed disable-new-starts. Review the proposed
   ceilings of 64 KiB per request body, 12 writes/session/minute, 3 starts/session/hour
   and 3 active Gateway-started runs against the measured host reserve. Broad command grants
   and unattended scheduling are outside this surface.
4. **Review SSE independently before enabling it.** Require an explicit
   `events.stream` grant for `GET /api/tasks/:id/events/stream`, task/repository binding,
   projected events and authentication before headers. Review `GET /api/tasks/:id/events`
   separately under `events.read`. Prove ingress passthrough, maximum lifetime of 15 minutes,
   caps of 2/session and 4/Gateway instance, 429 admission, immediate cleanup of
   connection slots and closure within two seconds of logout or revocation.
   Cover expiry, disconnect, process restart and reauthentication on reconnect.
   Reconnect must reconcile durable state for the same task/run without a URL token
   or duplicate launch. Retain the existing [V1 acceptance criteria](../adr/public-web-daily-driver-v1.md#seven-day-acceptance-plan).
5. **Authorize any live exposure separately.** Present the precise artifact, reviewed
   route matrix, controlled domain/IdP, ingress reachability, TLS and rollback
   receipts, resource margins and hosting eligibility and cost to the owner. A first canary requires
   separate read-only approval, followed by an explicit decision for each subsequent
   expansion. The current work is acceptance preparation only.

[#373]: https://github.com/osovlanski/ai-control-plan/pull/373
[#393]: https://github.com/osovlanski/ai-control-plan/pull/393
[#398]: https://github.com/osovlanski/ai-control-plan/pull/398
[#399]: https://github.com/osovlanski/ai-control-plan/pull/399
[#400]: https://github.com/osovlanski/ai-control-plan/pull/400
[#401]: https://github.com/osovlanski/ai-control-plan/pull/401
[#403]: https://github.com/osovlanski/ai-control-plan/pull/403
[#404]: https://github.com/osovlanski/ai-control-plan/pull/404
[#405]: https://github.com/osovlanski/ai-control-plan/pull/405
[#406]: https://github.com/osovlanski/ai-control-plan/pull/406
[#407]: https://github.com/osovlanski/ai-control-plan/pull/407
[#408]: https://github.com/osovlanski/ai-control-plan/pull/408
[#409]: https://github.com/osovlanski/ai-control-plan/pull/409
[#410]: https://github.com/osovlanski/ai-control-plan/pull/410
[#411]: https://github.com/osovlanski/ai-control-plan/pull/411
[#412]: https://github.com/osovlanski/ai-control-plan/pull/412
