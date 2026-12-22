# Host setup for the agent user (P0-A2)

Design: `docs/agentic-os-auto-copilot-plan.md` §C.0. Evidence from the spike:
`docs/spikes/p0-a1-isolation-notes.md` (PR #166). Inventory of plane-side spawns:
`docs/autopilot/spawn-inventory.md`.

The boundary: for a task created with `runAs: "agent"`, nothing that came from the repository or
from a provider runs as the plane user, and nothing running as `aos-agent` can reach the plane's
files, its API, Cockpit, or the network beyond HTTPS to Anthropic's published ranges
(`docs/autopilot/least-privilege-plan.md`).

| File | Installed as | What it is |
|---|---|---|
| `run-as-agent` | `/usr/local/lib/aos/run-as-agent` (root, 0755) | the one command the plane may run as `aos-agent`; starts a `systemd-run --user --scope` bounded by `RuntimeMaxSec`, or stops one |
| `accept-as-agent` | `/usr/local/lib/aos/accept-as-agent` (root, 0755) | P0-4 acceptance: run as root, makes a network namespace with only `lo` up (`unshare --net`), then drops to `aos-agent:aos` (`setpriv`, no capabilities, `no_new_privs`) in a system scope `aos-accept-<id>` bounded by `RuntimeMaxSec`; or stops one. Root does the namespace because `kernel.apparmor_restrict_unprivileged_userns=1` refuses an unprivileged one |
| `sudoers.d/aos` | `/etc/sudoers.d/aos` (root, 0440) | `ubuntu ALL=(aos-agent:aos) NOPASSWD:` `run-as-agent` only, plus `ubuntu ALL=(root) NOPASSWD:` `accept-as-agent` only, `env_reset` |
| `aos-agent-net.nft`, `aos-agent-net.service` | `/usr/local/lib/aos/`, `/etc/systemd/system/` | egress rules for uid 1002, loaded at boot: DNS to the stub, HTTPS to Anthropic's fixed ranges only, everything else refused |
| `aos-setup` | `/usr/local/lib/aos/aos-setup` | idempotent install of everything above, plus user, group and directories |
| `aos-status` | `/usr/local/lib/aos/aos-status` | read-only check, exit 1 on any gap |
| `aos-hold` | **not installed by aos-setup**; `/usr/local/lib/aos/aos-hold` (root, 0755), by hand | holds a stopped plane from outside for the first upgrade: closes the plane home, blocks unit starts, proves nobody is inside; see `docs/autopilot/first-upgrade-procedure.md` |
| `rollback.sh` | `/usr/local/lib/aos/rollback.sh` | reverts sudoers + nft only |
| `teardown.sh` | not installed | full removal, by hand only; deletes `aos-agent`'s Claude login |
| `sudoers.d/aos-operator` | **not installed**; when applied, as `/etc/sudoers.d/90-cloud-init-users` | proposal that narrows the plane user's own sudo; see below |
| `aos-close` | `/usr/local/lib/aos/aos-close` (root, 0755) | P0-3: at an autopilot window's close, stops every `aos-run-*.scope` and checks the slice is empty |
| `aos-close.service`, `aos-close.timer` | `/etc/systemd/user/` (root, 0644), enabled `--global`, `ConditionUser=aos-agent` | P0-3: runs `aos-close` every minute in `aos-agent`'s own user manager; works with the plane dead |

Layout it creates: `/var/lib/aos/profiles` (`ubuntu:aos`, 2750: the agent reads, cannot write) and
`/var/lib/aos/worktrees` (`ubuntu:aos`, 2770: the agent writes). The plane user is added to group
`aos`, so it can read and commit what the agent wrote and so its profile files keep the group.

## What changed against the spike's files

- `run-as-agent`: the working directory must resolve (`realpath`) under `/var/lib/aos/worktrees`.
  The spike matched the raw string, which accepted `…/worktrees/../..`, and also allowed
  `/home/ubuntu/workspace` and `/tmp/aos-spike`. `umask` is 007, not 027, so the plane user (group
  member) can commit and remove agent-written files. `stop` on a unit that already ended exits 0.
- `aos-setup`: profiles are setgid (2750); adds the plane user to `aos`; installs the tools
  root-owned under `/usr/local/lib/aos`; adds git `safe.directory` for the worktree tree to
  `aos-agent`'s own git config (never the system's, see `docs/autopilot/spawn-inventory.md`);
  reads the Claude binary as the plane user rather than as root.

## Apply (itay, on the box)

Changing the box is itay's action. Each step is safe to repeat.

```
cd <checkout>/setup
sudo ./aos-setup --no-net          # user, group, dirs, tools. No sudo or network rule yet.
echo 'sh /usr/local/lib/aos/rollback.sh' | sudo at now + 10 minutes   # safety net
sudo ./aos-setup                   # sudoers + nftables
sudo /usr/local/lib/aos/aos-status # expect every line "ok"
# from a second terminal: a fresh SSH login must still work. Then cancel the net:
sudo atrm <job>
```

Restart the plane afterwards, so it picks up group `aos`.

Then tell the plane the host is set up (`<workspace>/config.yaml`; every key has the default
shown in `apps/api/src/config.ts`, so an empty mapping is enough):

```yaml
execution:
  harnessModes: { single: true }
  agentUser: {}
```

A new Claude CLI version is a root-side copy: remove `/usr/local/lib/aos/claude` and re-run
`aos-setup --no-net`.

## The host gate and the close timer (P0-3)

Design: plan §C.2.5 and §C.2.6. Host drive: `docs/autopilot/p0-3-host-drive.md`.

- **Host gate** (observation, `apps/api/src/modules/host-admission.ts`): every autopilot launch
  check reads load per CPU, `MemAvailable`, free disk, and the cgroup tree of
  `user.slice/user-1002.slice`. Anything populated there other than the user manager's own
  `init.scope` (`systemd`, `(sd-pam)`) refuses the launch `host_busy`; so does anything
  unreadable. It is **fail-closed**: without `scheduler.admission.<pool>` every autopilot launch
  is refused. Floors (defaults shown):

  ```yaml
  scheduler:
    resources: { oci-heavy: 1 }
    admission:
      oci-heavy: { maxLoadPerCpu: 1.5, minFreeMemMb: 1024, minFreeDiskMb: 5120 }  # diskPath: the agent worktrees root
  ```

- **Close schedule**: at boot and at every launch check the plane rewrites
  `/var/lib/aos/schedule/windows` (dir `ubuntu:aos` 2750, file 0640) from its windows table. If
  it cannot, the check refuses: nothing runs whose close the timer does not know.
- **Close timer**: `aos-close.timer` fires every minute in `aos-agent`'s user manager. Within 15
  minutes after a listed close it runs `systemctl --user stop 'aos-run-*.scope'` and fails the
  unit (`sudo -u aos-agent env XDG_RUNTIME_DIR=/run/user/1002 systemctl --user status aos-close.service`) if the slice is not empty
  after 10 s. It also stops a manual agent task still running at that moment.

## The nightly backup timer and the off-host hook (P0-7)

Not installed by `aos-setup`; itay installs it as the plane's operator user (a user unit, no root).
`setup/aos-backup` runs `pnpm --filter @agent-plane/api backup` (local, integrity-checked, pruned),
then an optional off-host hook. The timer fires at 03:30 local plus up to 20 minutes of jitter and
catches up after downtime (`Persistent=true`).

```sh
# install
mkdir -p ~/.config/systemd/user ~/.config/aos
cp setup/aos-backup.service setup/aos-backup.timer ~/.config/systemd/user/
echo "AOS_REPO_DIR=$PWD" > ~/.config/aos/backup.env      # the repo checkout; nothing else goes here
systemctl --user daemon-reload
systemctl --user enable --now aos-backup.timer
systemctl --user start aos-backup.service && journalctl --user -u aos-backup.service -n 20   # one run now

# rollback
systemctl --user disable --now aos-backup.timer
rm ~/.config/systemd/user/aos-backup.{service,timer} && systemctl --user daemon-reload
```

`loginctl enable-linger <user>` must be on, or a user timer only runs while logged in.

**Off-host hook (off by default).** If `~/.config/aos/backup-offhost` (or `$AOS_BACKUP_HOOK`) exists,
it runs after each backup with `$1` the new `.db` and `$2` its `.json` manifest (also
`AOS_BACKUP_DB`, `AOS_BACKUP_MANIFEST`). It is yours: the repo holds no destination, host or
credential. It is refused unless it is a regular file, not a symlink, owned by the user, executable
and not group/world-writable. A nonzero exit or more than `AOS_BACKUP_HOOK_TIMEOUT` seconds (1800)
fails the unit; the local copy stays. Copy the `.db` and `.json` together, and encrypt client side
before they leave the box (D-11). The destination is still itay's decision. On the reference host the timer and an encrypted off-host hook are installed and working: the 2026-12-09 scheduled run and two manual runs (21:41Z, 22:15Z) each uploaded an encrypted copy.

## The operator secret (itay only)

`POST /api/autopilot/start`, `/release` and `/resolve` need `autopilot.operate`. No stored
credential and no browser session can carry it. Only the operator secret does, and only its
SHA-256 is on the box. `stop` stays on `commands.write`.

Best: make the secret on your own device and give the box the hash only.

```
# your device
SECRET="aop_$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')"; printf %s "$SECRET" | sha256sum
# the box
pnpm --filter @agent-plane/api rotate-operate -- --hash sha256:<the hex>
```

Or let the box generate it and print it once (`pnpm --filter @agent-plane/api rotate-operate`).
Run that in your own terminal, not from an agent session.

## Narrowing the plane user's sudo (NOT applied; needs itay's explicit OK)

Finding from the spike: cloud-init gives `ubuntu ALL=(ALL) NOPASSWD:ALL`. While that holds, the
plane user is root, so the agent boundary protects the plane from `aos-agent` but not the box
from anything that runs as `ubuntu` (the plane itself, or an agent session on this box).

`sudoers.d/aos-operator` replaces the cloud-init rule with: sudo for everything **with ubuntu's
password**, and no-password sudo only for the read-only `aos-status` (the root-owned copy under
`/usr/local/lib/aos`, no arguments). The plane's two lines in `/etc/sudoers.d/aos` stay as they
are. Root stays reachable for a human, and no process on the box holds the password. `aos-setup`
and `rollback.sh` now need the password too (2026-12-09): nothing automated calls them, and a
no-password `rollback.sh` let any `ubuntu` process remove the agent boundary.

It must be installed **as** `/etc/sudoers.d/90-cloud-init-users`. Under its own name it would sit
next to the cloud-init file and leave its NOPASSWD ALL in force; under a name that sorts after
`aos` its password-gated `ALL` would override the plane's NOPASSWD lines. First confirm which file
holds the grant: `sudo grep -rn NOPASSWD /etc/sudoers /etc/sudoers.d/`. Full plan, inventory and
container validation: `docs/autopilot/least-privilege-plan.md`.

Consequences to accept first:

- Every agent session on this box that uses `sudo` today stops being able to. That is the point,
  and it also ends "an agent fixes the host for me".
- A lockout is possible if the password is not set first. Keep the OCI serial console as the
  way back in, and test it before you start.

Steps:

```
sudo passwd ubuntu                                  # 1. set a password only you know
sudo ./aos-setup --no-net                           # 2. root-owned tools in /usr/local/lib/aos
sudo visudo -cf sudoers.d/aos-operator              # 3. must print "parsed OK"
sudo cp /etc/sudoers.d/90-cloud-init-users /root/90-cloud-init-users.bak
echo 'cp /root/90-cloud-init-users.bak /etc/sudoers.d/90-cloud-init-users' | sudo at now + 10 minutes
sudo install -o root -g root -m 0440 sudoers.d/aos-operator /etc/sudoers.d/90-cloud-init-users
sudo visudo -c
# 4. in a NEW SSH session:
sudo -k; sudo -n true                               #    must fail: "a password is required"
sudo -n /usr/local/lib/aos/aos-status               #    must work without a password
sudo true                                           #    must work with the password
sudo atrm <job>                                     # 5. only now cancel the safety net
```

Check that no other file under `/etc/sudoers.d` and no group (`sudo`, `admin`) still grants
`ubuntu` a no-password rule: `sudo -l -U ubuntu`. cloud-init writes its file once per instance,
so it does not come back on reboot; it would on a re-provisioned instance.

## Known gaps (recorded, not hidden)

- A worktree made with `git worktree add` from a repository under `/home/ubuntu` keeps its
  metadata in that repository's `.git`, which `aos-agent` cannot read. The agent can edit files
  in the worktree but cannot run `git` there. Cloning the repository into the `aos` tree is P0-6.
- Every agent task's worktree is in one group-writable tree, so an agent run can touch another
  agent task's worktree. Runs are serial for the first loop (`oci-heavy: 1`).
- Egress (2026-12-09 rule): HTTPS only to Anthropic's fixed ranges (`160.79.104.0/23`,
  `153.61.224.0/22`, `2607:6bc0::/48`). The agent's Claude login refreshes its token at
  `platform.claude.com`, which must resolve inside them on the box; check before applying. DNS to
  the stub stays open (a residual exfiltration channel). Set `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`,
  `DISABLE_AUTOUPDATER=1` and `ENABLE_CLAUDEAI_MCP_SERVERS=false` in aos-agent's
  `~/.claude/settings.json` `env`, so the CLI does not call hosts it can no longer reach. Before this
  rule, any HTTPS host was allowed. Acceptance with no network is `accept-as-agent`'s (§C.2.7).
- Live session input and the K3 quota probe read the plane user's `~/.claude`, which holds no
  login for an agent run. Both stay off for agent tasks.
- Not tested: a reboot (does `aos-agent-net.service` load before the first agent run).
