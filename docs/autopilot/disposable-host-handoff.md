# Disposable Linux host handoff (for Codex)

Status: handoff, nothing provisioned. Written at the [V1 final release gate](personal-daily-driver-v1-readiness.md#final-release-gate-2026-12-10) on 2026-12-10.

The V1 trial runs on the OCI reference host, which has one CPU and the live plane. Several drills need a real systemd host but must not run there: they kill the plane, hold the CPU for an hour, or open scratch windows. A disposable host takes them. This file is what a Codex session needs to run them, and what the owner decides before it starts.

## What it is for, in order

| # | Drill | Why it needs a host | Closes |
|---|---|---|---|
| 1 | Acceptance capacity: the reviewed checkpoint through the unmodified acceptance executor, primed frozen store, cold workspace against warm cache, default against lower worker concurrency, per-command wall time, process-tree CPU, peak memory, pressure and disk I/O | Needs a one-CPU host comparable to OCI, and a larger one, with no live plane on it | [g15-acceptance-capacity.md](g15-acceptance-capacity.md) "Next measurement" steps 1 to 3; gives the window length and timeout margin for full-gate items |
| 2 | Live G3: `kill -9` a plane whose attempt is `running` inside a real `aos-run-*` scope, then restart; and the `RuntimeMaxSec` variant of G20 | Needs `aos-agent`'s user manager, real scopes, the close timer and the host exit evidence | The lifecycle residual the V1 gate names; matrix G3 TEST ONLY → host evidence |
| 3 | G25 live: `POST /api/autopilot/stop` with `now` during a run and during acceptance | Real scope and acceptance namespace | Route-level stop for the G19 restricted workflow (now mechanism-level only) |

Later, only if the owner asks: G1 (three items in one window), G5 (window cut), G19 (final check during provisioning and slot wait, replay), G26 (composed run with a skill and an MCP server, then restart). They are V1 exclusions today; do not run them unprompted.

## Owner decisions before Codex starts

1. **Provider and size.** G18 used EC2. One host shaped like OCI (1 vCPU, about 6 GB RAM, Ubuntu with `kernel.apparmor_restrict_unprivileged_userns=1`, systemd with cgroup v2) for drills 1 to 3, plus one larger host for the drill 1 comparison. The host must have no route to the OCI box or its tailnet.
2. **Credentials.** None of the OCI host's secrets go to the disposable host: no plane credential, no operator secret, no GitHub token, no heartbeat URL, no notifier topic. Drills 2 and 3 can run on the `fake` provider and a fake GitHub as `g3-crash-drill.md` does, except that the session must run through the real `run-as-agent`. A real Claude session (only if the owner wants drill 2 on the real provider) needs a Claude login on `aos-agent` there and spends quota: the owner's call, and the login is removed at teardown.
3. **Who runs it.** A Codex session with shell on the host, or the owner pasting commands. Either way the host is destroyed afterwards.

## Host setup (on the disposable host only)

```sh
# as a sudo-capable admin user; the plane user is `ubuntu`, as on OCI
sudo apt-get install -y git sqlite3 nftables acl build-essential python3
# Node 22 and the pinned pnpm (10.33.0, from package.json "packageManager")
git clone https://github.com/osovlanski/ai-control-plan ~/workspace/personal/ai-control-plan
cd ~/workspace/personal/ai-control-plan && corepack enable && pnpm install --frozen-lockfile
cd setup && sudo ./aos-setup --no-net && sudo ./aos-setup   # as setup/README.md "Apply": user, group, wrappers, sudoers.d/aos, egress table, close timer
sudo /usr/local/lib/aos/aos-status                            # every line "ok"
# then the close timer and host gate as in setup/README.md (P0-3) and docs/autopilot/p0-3-host-drive.md step 0
```

Use a scratch workspace (`AGENT_PLANE_HOME` in a new directory), a `FAKE-drill-operate-not-real` operator secret, and a loopback port other than 4176 so a copied command can never hit a live plane. Never copy the OCI database; drills create their own data.

## Rules the session follows

- The repository's `AGENTS.md`: own worktree, one verdict per drill (PASS, FAIL, BLOCKED, SKIP), no partial pass, the diff is ground truth, agents never merge.
- No secrets, tokens, hostnames, IP addresses or provider transcripts in the repository, logs or PR bodies. Timing and outcome aggregates only for drill 1.
- One heavy job at a time.
- Results land as a docs PR: drill 1 extends `g15-acceptance-capacity.md`; drills 2 and 3 add dated evidence to `g3-crash-drill.md` and the matrix rows G3, G20 and G25 with the status word the evidence supports. A disposable host is not the reference host: record it as such and let the owner decide whether it counts for a row that says "OCI".

## Teardown

Destroy the host. If a Claude login or any token was placed on it, revoke it first and record the revocation (as G18 did for the GitHub token).

## Paste-ready prompt (Codex)

> Repository osovlanski/ai-control-plan, main. Read AGENTS.md, docs/PROJECT_MEMORY.md and docs/autopilot/disposable-host-handoff.md. You are on a disposable Linux host the owner provisioned for this work; it is not the OCI reference host and holds none of its secrets. Set the host up as the handoff says, with a scratch workspace on a port other than 4176 and FAKE-*-not-real secrets. Run drill 1 (acceptance capacity) first and stop after it to report; run drills 2 and 3 only if the owner says so. One heavy job at a time. Report one verdict per drill with the raw capture attached, then open a docs-only PR with the evidence. Do not run the "later" drills, do not touch any other host, and do not merge.
