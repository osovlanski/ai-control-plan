# Least privilege and egress hardening plan (2026-12-09)

Status: **S1 and S2 applied on the OCI host on 2026-12-09** (owner-run on the box, output pasted in the
project thread; no Claude host access). S1, the agent egress table, was applied at 11:10Z, removed by a
timed rollback and re-applied at 20:47Z; a `claude -p` call as `aos-agent` returned and `example.com` was
refused. S2, the sudo narrowing, was installed at 21:15Z: with the password cache cleared both probes
required a password, the plane's two wrapper lines and `aos-status` still ran without one, and the
timed restore job was removed (`sudo atq` empty). The old file is kept as `/root/90-cloud-init-users.bak`.
The live autopilot run that this status waited for happened on 2026-12-10 (window `apw_06527433`,
draft PR #422): the agent and acceptance wrappers launched with no password prompt, and S3 is recorded
in the G0 and G21 rows of the proof matrix (G21 PASS; G0 waits for the host run of
[g0-provider-probe.md](g0-provider-probe.md)). The original plan text follows.

Original status: plan, validated in a disposable container.
Applying either change is itay's decision (blocker B5 in the post-G15 V1 readiness plan): ship V1
with the current open egress and blanket sudo, or harden first. This document does not accept
any risk on his behalf.

Repo files changed with this plan: `setup/sudoers.d/aos-operator`, `setup/aos-agent-net.nft`,
`setup/README.md` (isolation sections). `aos-setup` installs the new nft file on its next full run;
it never installs `aos-operator`.

## 1. What the host is claimed to have today

Read on the OCI host on 2026-12-09 by the reconciliation thread. **Not re-read for this plan** (it
was written in a cloud container with no host access). Each line has an owner re-check in §7.

| Claim | Source | Repo evidence |
|---|---|---|
| The plane user (`ubuntu`) has `(ALL) NOPASSWD: ALL` and `(ALL : ALL) ALL` | `sudo -l -U ubuntu` | The second is Ubuntu's `%sudo ALL=(ALL:ALL) ALL` (password-gated). The first matches the cloud-init file `setup/README.md` names (`/etc/sudoers.d/90-cloud-init-users`); `aos-status` prints a note while it holds. Which file holds it was **not** read (`/etc/sudoers.d` needs root). |
| `/etc/sudoers.d/aos` holds the two narrow plane lines | host `cmp` with `setup/` | `setup/sudoers.d/aos` |
| The `aos_agent_net` rule for uid 1002 accepts TCP 443 to any address | `nft list` | `setup/aos-agent-net.nft` on main: `tcp dport 443 accept` |
| Acceptance runs in `accept-as-agent`'s `unshare --net` namespace | journal, `acceptance_runs` | `setup/accept-as-agent`, `apps/api/src/modules/acceptance-run.ts` (`offline: true`) |

**Finding on the reconciliation (§2 item 6):** it says installing `aos-operator` "as written" would
not remove the NOPASSWD ALL grant. The file's header and `setup/README.md` already said to install
it **as** `/etc/sudoers.d/90-cloud-init-users`, replacing the cloud-init file. That does remove the
grant, *if* the grant lives in that file. Installed under its own name it would not. The header now
says this in its first lines, and §7 step S0 makes the owner confirm which file holds the grant
before anything is replaced.

## 2. Inventory of privileged calls

Grep of `apps/`, `packages/`, `scripts/`, `setup/` and `docs/autopilot/` for `sudo`, `systemctl`,
`systemd-run`, `setpriv` and `nft` at main `6045176`.

### Automated (must keep working without a password)

| Caller (runs as) | Call | Sudo rule needed |
|---|---|---|
| Plane, Claude agent launch (`packages/adapters/src/claude.ts` `agentSudoArgs`) | `sudo -n -u aos-agent -g aos -- /usr/local/lib/aos/run-as-agent run <id> <secs> <cwd> -- claude …` | `sudoers.d/aos` line 1 |
| Plane, scope stop (`claude.ts` `stopAgentUnit`, `exit-evidence.ts` agent stop) | `sudo -n -u aos-agent -g aos -- run-as-agent stop <id>` | `sudoers.d/aos` line 1 |
| Plane, acceptance (`acceptance-run.ts` `agentAcceptanceExecutor`) | `sudo -n -- /usr/local/lib/aos/accept-as-agent run\|stop …` (root, then `setpriv` to aos-agent) | `sudoers.d/aos` line 2 |
| Plane, plane-lane scopes (`claude.ts`, `exit-evidence.ts`) | `systemd-run --user --scope`, `systemctl --user stop` in its **own** manager | none |
| Plane, host gate (`host-admission.ts`) | reads `/proc`, cgroup files | none |
| Plane, heartbeat (`autopilot-heartbeat.ts`) | `fetch()` from the plane process | none; egress as `ubuntu` |
| `aos-close.timer` (`/etc/systemd/user`, `ConditionUser=aos-agent`) | `systemctl --user stop 'aos-run-*.scope'` in aos-agent's own manager | none |
| `aos-agent-net.service` (system unit, root) | `nft -f` | none (root) |
| `aos-backup.timer` (plane user unit) + off-host hook | `pnpm … autopilot-backup.ts`, then the operator's hook | none; hook egress as `ubuntu` |
| `aos-provider-lab.timer` (plane user unit) | `pnpm provider:lab …` | none |
| `aos-backup-evidence`, `aos-oci-ops-publish`, `aos-oci-ops-worker` | **not in this repo** (operator-owned, e.g. `~/.config/aos/backup-evidence.py`) | **unknown: owner re-check S0** |

Only Claude has an agent-user launcher (`claude.ts` refuses `runAs` without one; no other adapter
reads `runAs`), so the only provider an agent session runs is Claude Code. Commits, pushes and
GitHub calls are the plane's, over the plane user's SSH remote (`/var/lib/aos/repos/…`,
`docs/project-memory-log.md`, P0-6 box setup). The agent needs no GitHub and no Codex endpoint.

### Human (operator runbooks; a password prompt is acceptable)

`aos-setup`, `aos-status`, `rollback.sh`, `teardown.sh`, `visudo`, `passwd`, `at`/`atrm`
(`setup/README.md`), `tailscale serve` (`mobile-web-rollout.md`), notifier install
(`notifier.md`: `install`, `systemctl enable`), and `journalctl`/`systemctl` reads in the runbook.

## 3. The sudoers diff

`setup/sudoers.d/aos-operator`, installed as `/etc/sudoers.d/90-cloud-init-users`:

```diff
 ubuntu ALL=(ALL) ALL
-ubuntu ALL=(root) NOPASSWD: /usr/local/lib/aos/aos-setup "", /usr/local/lib/aos/aos-setup --no-net, /usr/local/lib/aos/aos-status "", /usr/local/lib/aos/rollback.sh ""
+ubuntu ALL=(root) NOPASSWD: /usr/local/lib/aos/aos-status ""
```

After it, `ubuntu` keeps exactly three no-password rules: `run-as-agent` as `aos-agent:aos`,
`accept-as-agent` as root (both unchanged, `/etc/sudoers.d/aos`), and `aos-status` with no
arguments. Everything else needs ubuntu's password, which no process on the box holds.

Why `aos-setup` and `rollback.sh` lost NOPASSWD: nothing automated calls them; the `at` safety net
runs as root already; and a no-password `rollback.sh` let any process running as `ubuntu` delete
`/etc/sudoers.d/aos` and the agent egress table without the password. `aos-status` stays because it
is read-only and useful to an evidence thread.

**Order matters.** sudo applies the last matching rule. `90-cloud-init-users` sorts before `aos`,
so the NOPASSWD plane lines win over `ubuntu ALL=(ALL) ALL`. Installed under a name that sorts after
`aos` (for example `zz-aos-operator`), the password-gated `ALL` would win and the plane's
`sudo -n` calls would start failing.

## 4. The egress allowlist

### Options

| Option | How | Fails when |
|---|---|---|
| **A. Fixed Anthropic ranges in nft (chosen)** | named sets `anthropic_v4` (`160.79.104.0/23`, `153.61.224.0/22`) and `anthropic_v6` (`2607:6bc0::/48`), TCP 443 only; everything else refused | Anthropic moves an endpoint outside its published ranges (documented as fixed, "will not change without notice"); a needed host is not in them (see failure modes) |
| B. Names resolved by a timer into an nft set | a root timer resolves hostnames into the set | CDN IP churn between runs; DNS answers for a name differ per query; the timer is one more root job. Worse than A for hosts with fixed ranges, needed only for hosts without them |
| C. Local CONNECT proxy with a hostname allowlist | nft lets uid 1002 reach only `127.0.0.1:<proxy>`; the proxy (own user) allows CONNECT to listed names on 443; Claude Code honours `HTTPS_PROXY` | a proxy process to run and patch; tools that ignore `HTTPS_PROXY`; still needs DNS on the proxy side |

A is chosen because every host an agent session needs is in Anthropic's fixed ranges, so no timer,
DNS dependency or proxy is added. Choose C only if S0 finds a needed host outside the ranges.

### What Claude Code needs, and what A blocks

From [Claude Code network config](https://code.claude.com/docs/en/network-config) and
[Anthropic IP addresses](https://platform.claude.com/docs/en/api/ip-addresses), checked 2026-12-09:

| Host | Use | Under A |
|---|---|---|
| `api.anthropic.com` | model API, feature flags, WebFetch domain check | allowed (in range) |
| `platform.claude.com` | **OAuth token refresh** for the aos-agent login | allowed **if** it resolves in range on the box (it did from the cloud container: S0 re-checks) |
| `claude.ai` | account auth | allowed if in range (same check) |
| Datadog intake hosts | optional telemetry / error reports | refused; turn off with `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` |
| `downloads.claude.ai` | auto-updater | refused; the agent's binary is the root-owned copy in `/usr/local/lib/aos` and cannot update anyway; `DISABLE_AUTOUPDATER=1` |
| `mcp-proxy.anthropic.com` | claude.ai connectors | refused; `ENABLE_CLAUDEAI_MCP_SERVERS=false` (the plane already sets `disableClaudeAiConnectors` on curated launches) |
| `registry.npmjs.org`, `github.com` | plugin installs, `npx` MCP servers | refused. Agent profiles must not depend on them |
| any other host | WebFetch, `curl` from a Bash tool | refused. That is the point: it is the exfiltration path B5 names |

### Failure modes

- **OAuth refresh outside the ranges.** Then the aos-agent login works until its token expires and
  every later agent launch fails to authenticate. S0 checks the resolution; the first agent run
  after the token's expiry is the live proof. Fallback: option C, or add the specific range.
- **Range change by Anthropic.** Agent runs fail fast (TCP reset) with a connection error, not a
  hang. Watch Anthropic's IP page; update the set and re-run `aos-setup`.
- **DNS.** Still needed (to the `127.0.0.53` stub only). DNS stays a low-bandwidth exfiltration
  channel through the stub resolver. Not closed by this plan; recorded as residual.
- **Quota-check endpoints.** The K3 quota probe is off for agent tasks and runs as the plane user
  (`p0-8`), so it is unaffected.
- **Blocked hosts fail fast.** The rule ends with `reject` (TCP reset, ICMP admin-prohibited), not
  `drop`, so a telemetry or WebFetch call to a refused host does not stall a session on a timeout.
  The loopback, tailnet and private-range rules stay `drop`, as validated in G0.
- **IPv6.** Allowed only to `2607:6bc0::/48`. If the box has no IPv6 route this changes nothing.
- **Reboot ordering** (existing gap): not tested whether `aos-agent-net.service` loads before the
  first agent run.

## 5. Validation in a disposable container

Ubuntu 24.04.5, sudo 1.9.15p5, nft 1.0.9, run as root in an ephemeral cloud container that was
discarded afterwards. **No OCI host was touched.** Two network namespaces stood in for the box and
the internet; documentation addresses (`198.18.0.0/30`, `203.0.113.80`, `10.0.0.5`) stood in for the
real network, and listeners on `160.79.104.10` and `153.61.224.5` stood in for Anthropic.

**Stand-ins (not exercised):** systemd was not PID 1, so `systemd-run` was a stand-in that drops its
options and execs the command. `RuntimeMaxSec`, scope stop and the user manager are therefore not
validated here (unchanged by this plan). The cloud-init grant was simulated as
`ubuntu ALL=(ALL) NOPASSWD:ALL` in `90-cloud-init-users`. No real Claude session ran (no login in the
container), so the Claude-specific env settings in §4 are not validated.

Script and full capture: `validate.sh` and `final.txt`, kept with the project files
(`least-privilege/`). Transcript summary, 32 checks, 0 failures:

```
=== 2. sudoers: today's state (simulated cloud-init grant + setup/sudoers.d/aos)
    (ALL : ALL) ALL
    (ALL) NOPASSWD: ALL
    (aos-agent : aos) NOPASSWD: /usr/local/lib/aos/run-as-agent
    (root) NOPASSWD: /usr/local/lib/aos/accept-as-agent
PASS  before: plane user is passwordless root
=== 3. narrowing: install setup/sudoers.d/aos-operator AS 90-cloud-init-users
/etc/sudoers.d/90-cloud-init-users: parsed OK
    (ALL : ALL) ALL
    (ALL) ALL
    (root) NOPASSWD: /usr/local/lib/aos/aos-status ""
    (aos-agent : aos) NOPASSWD: /usr/local/lib/aos/run-as-agent
    (root) NOPASSWD: /usr/local/lib/aos/accept-as-agent
PASS  no blanket NOPASSWD rule for ubuntu
PASS  sudo -n true refused (password required)
PASS  sudo true with the password works (human path)
PASS  plane: run-as-agent as aos-agent:aos, no password         -> aos-agent
PASS  plane: run-as-agent stop, no password
PASS  plane: accept-as-agent as root, no password               -> aos-agent, links: lo
PASS  plane: accept-as-agent stop, no password
PASS  aos-status (exact, no args) without a password
PASS  aos-status with an argument refused
PASS  rollback.sh without a password refused (was NOPASSWD)
PASS  aos-setup without a password refused (was NOPASSWD)
PASS  run-as-agent as root refused
PASS  nft without a password refused
PASS  visudo/editing sudoers without a password refused
=== 4a. OLD rule (origin/main) for comparison
PASS  old rule: agent reaches an arbitrary HTTPS host (the gap)  203.0.113.80:443 -> HELLO
=== 4b. NEW rule (loaded twice: idempotent)
PASS  agent -> Anthropic range 160.79.104.0/23 :443 allowed
PASS  agent -> Anthropic range 153.61.224.0/22 :443 allowed
PASS  agent -> other HTTPS host refused (fast reset)            0.0s Connection refused
PASS  agent -> Anthropic range on another port refused
PASS  agent -> private range dropped                            4.0s timeout
PASS  agent -> loopback plane API dropped                       4.0s timeout
PASS  agent -> DNS stub 127.0.0.53:53/udp allowed
PASS  agent -> UDP/443 (QUIC) to other host refused
PASS  plane user (heartbeat path) -> other HTTPS host unaffected
PASS  plane user -> loopback plane API unaffected
PASS  acceptance (accept-as-agent) offline: Anthropic range unreachable   Network is unreachable
PASS  acceptance: its own loopback works (tests serving on 127.0.0.1)
=== 5. aos-backup as the plane user, fake off-host hook that does an HTTPS connect
PASS  aos-backup + hook as plane user inside the box netns       fake upload ... done; off-host copy done
PASS  hook ran and 'uploaded' the manifest
=== 6. rollback.sh (timed safety net) still restores the old state
PASS  rollback removed the nft table
PASS  rollback removed /etc/sudoers.d/aos
failures: 0
```

## 6. Rollback

- **Egress:** `rollback.sh` (removes the nft table and `/etc/sudoers.d/aos`; validated above) is the
  timed safety net, queued with `at` before the change and cancelled after the checks. To return
  to the old allow-any-443 rule rather than no rule: `git checkout origin/main -- setup/aos-agent-net.nft`
  and `sudo ./aos-setup`. Note `rollback.sh` also removes the plane's sudo lines, so after it fires
  agent and acceptance runs fail until `aos-setup` runs again; it is a safety net, not a steady state.
- **Sudo:** the README's `at` job copies `/root/90-cloud-init-users.bak` back after 10 minutes unless
  cancelled. If locked out after cancelling it: the OCI serial console, as root. `rollback.sh` does
  **not** undo the sudo narrowing.

## 7. Owner steps (itay, on the box)

Each step is separate; S1 and S2 can be taken alone. Do them in a terminal you hold, not from an
agent session (after S2, an agent session on the box cannot use sudo anyway).

**S0. Re-verify, read-only (do this first).**

```
sudo grep -rn 'NOPASSWD' /etc/sudoers /etc/sudoers.d/      # which file grants ubuntu NOPASSWD ALL?
sudo -l -U ubuntu
sudo nft list table inet aos_agent_net                     # today's rule: tcp dport 443 accept
for h in api.anthropic.com platform.claude.com claude.ai; do getent ahosts $h | awk '{print $1}' | sort -u; done
                                                           # every address must be in 160.79.104.0/23,
                                                           # 153.61.224.0/22 or 2607:6bc0::/48
grep -rn 'sudo' ~/.config/systemd/user/ ~/.config/aos/ 2>/dev/null   # backup-evidence, oci-ops: any sudo?
systemctl --user cat aos-backup-evidence aos-oci-ops-publish aos-oci-ops-worker | grep -n Exec
```

Stop if the grant is in a file other than `90-cloud-init-users`, if any Anthropic name resolves
outside the ranges (use option C instead), or if an operator timer calls `sudo` (add a rule for it
first).

**S1. Egress allowlist.** Claude Code settings for the agent first, so it stops calling hosts it
will lose (merge into an existing `env` block if the file exists):

```
sudo -u aos-agent -H sh -c 'cat ~/.claude/settings.json 2>/dev/null'
# add to its "env": CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1, DISABLE_AUTOUPDATER=1,
#                   ENABLE_CLAUDEAI_MCP_SERVERS=false
cd <checkout>/setup && git pull
echo 'sh /usr/local/lib/aos/rollback.sh' | sudo at now + 10 minutes
sudo ./aos-setup                   # installs the new aos-agent-net.nft and reloads it
sudo nft list table inet aos_agent_net    # shows the anthropic_v4 / v6 sets
sudo -u aos-agent -H curl -sS -m 5 -o /dev/null -w '%{http_code}\n' https://api.anthropic.com/   # an HTTP code
sudo -u aos-agent -H curl -sS -m 5 https://example.com/ ; echo "exit $?"                          # refused at once
sudo atrm <job>
```

Then one real agent task (any small `runAs: agent` item) must complete, and a later one after the
aos-agent OAuth token's expiry must still authenticate. Both are the live proof of S1.

**S2. Sudo narrowing.** Exactly the steps in `setup/README.md` ("Narrowing the plane user's sudo"):
set ubuntu's password, test the serial console, back up `90-cloud-init-users`, queue the restore with
`at`, install `aos-operator` **as `90-cloud-init-users`**, check from a new SSH session, then cancel.
After it, check the plane still launches: `sudo -n -u aos-agent -g aos -- /usr/local/lib/aos/run-as-agent stop probe`
must exit 0 without a prompt, and the next acceptance run must record its commands.

**S3. Record.** Update the G0 and G21 rows of `docs/autopilot/stage4-proof-matrix.md` with the dated
host evidence (the G21 egress caveat closes only with S1's live checks).

## 8. Residual risk after S1 and S2

- A process running as `ubuntu` (the plane, or any Claude session on the box as `ubuntu`) still
  reads every plane secret and has unrestricted egress as `ubuntu`. This plan narrows what it can do
  as root, not as itself.
- An agent session can still send data to Anthropic (its own provider) and through DNS lookups.
- `aos-agent` can still write any agent task's worktree (existing gap; runs are serial).
