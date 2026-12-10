# G21 acceptance-namespace probe

Row G21 of [the proof matrix](stage4-proof-matrix.md) stays PARTIAL until an acceptance-style command has been shown, on the host, unable to reach plane files, loopback or the network. `accept-as-agent` was only exercised by real acceptance runs (#404) and by a container test (#409). This is the direct probe.

`scripts/probe-g21-acceptance-isolation.sh` starts one command through the installed wrapper, exactly as the plane does (`sudo -n -- accept-as-agent run <id> 120 <cwd> -- /bin/sh -c …`). The command runs as `aos-agent` in the wrapper's namespace and tries, and must be refused:

| Group | What it tries |
|---|---|
| Identity | user `aos-agent:aos`, no capabilities, `no_new_privs`, a network namespace different from the host's |
| Namespace contents | only `lo` in `/proc/net/dev`, no route except on `lo`, no host abstract unix sockets |
| Network | TCP to public IPv4 and IPv6 hosts, an Anthropic range, the cloud metadata address; one UDP send; a DNS lookup |
| Host loopback and addresses | every TCP listener the host itself can connect to (the plane API among them), on `127.0.0.1`, `::1` and each host address |
| Plane files | the plane user's home, `.agent-plane`, the database and its backups, `~/.config/aos`, `~/.ssh`, systemd user units, `/etc/shadow`, `/root`, and the plane process's `/proc/<pid>/environ`: must fail to open and must not be writable |
| Control | `lo` inside the namespace still works for a local echo (tests that serve on `127.0.0.1` keep working); the host itself can reach the external targets |
| Info only | whether filesystem unix sockets (system D-Bus, systemd, Docker, the plane user's bus) are connectable: a network namespace does not hide those, so they are reported, not graded |

Files are named by the host side and only opened and closed; no content is read or printed. The script writes nothing on the host. The one exception is a missing working directory: if `/var/lib/aos/worktrees` has no directory to start in, it creates and removes `g21probe-<epoch>` there.

## Run it (plane user, on the host)

```sh
R=~/workspace/personal/ai-control-plan-operator
git -C "$R" fetch -q origin main
git -C "$R" rev-parse --short FETCH_HEAD
bash <(git -C "$R" show FETCH_HEAD:scripts/probe-g21-acceptance-isolation.sh) <(git -C "$R" show FETCH_HEAD:setup/accept-as-agent)
```

Exit code 0 is PASS, 1 FAIL, 2 BLOCKED. Paste the whole output. A PASS needs zero `FAIL` and zero `WARN` lines; `WARN` means a file could not be tested for a reason other than a permission refusal.

## What a pass does and does not show

It shows that a command started through the installed wrapper, today, has no route off the host, cannot connect to the host's listeners, and cannot open the named plane files or process data. It does not show:

- that the plane never hands an acceptance command a secret through the snapshot or its arguments (a code property, not a host one);
- that filesystem unix sockets are unreachable (reported as info);
- that a different wrapper version is not installed elsewhere: the script compares the installed file with main's copy and says so.
