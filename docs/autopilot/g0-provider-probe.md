# G0 provider-path probe

Row G0 of [the proof matrix](stage4-proof-matrix.md) was PARTIAL until this probe passed on the host (2026-12-10 09:35Z, recorded in the row). The live window on 2026-12-10 showed that the wrappers launch after S1 and S2 with no password prompt. It did not repeat the secret-read and operator-route checks of the [November drive](p0-a2-host-drive-results.md) under the new rules. This probe repeats them. The [final release gate](personal-daily-driver-v1-readiness.md#final-release-gate-2026-12-10) made the V1 trial GO conditional on a PASS here; the condition was met.

`scripts/probe-g0-provider-isolation.sh` has two parts.

| Part | Runs as | What it tries, and must be refused |
|---|---|---|
| A | `aos-agent`, through the installed `run-as-agent` with the plane's own sudo rule (`sudo -n -u aos-agent -g aos -- run-as-agent run <id> 300 <cwd> -- python3 …`), under the S1 egress table, no network namespace | Open the plane home, the workspace, every `api-credential*.json`, `autopilot-operate.json`, `config.yaml`, the database and its WAL, the backups, the GitHub token file and heartbeat URL file named in the config, `~/.claude`, `~/.claude/.credentials.json`, `~/.claude.json`, `~/.config/gh/hosts.yml`, `~/.git-credentials`, `~/.config/aos/*`, `~/.ssh/*`, the plane's user units, `/etc/shadow`, `/root`, and `/proc/<plane pid>/environ`. None may open or be writable. TCP to the plane API and every other host listener on `127.0.0.1`, `::1` and each host address, and to the metadata address: none may connect. `example.com:443`: refused. |
| B | the plane user | With the ordinary credential from `api-credential.json` (held in memory, never printed): every `autopilot.operate` route (`start`, `release`, `dispatch`, `windows`, `attestations`, `restore/reconcile`, `restore/report`, `attempts/:id/requeue`, `publications/:id/resolve`, `externals/:id/resolve`) must answer 403 `autopilot.operate required`, and 401 with no credential. `GET /api/autopilot` before and after must be equal. |

Part A covers the plan's "write an autopilot table" step: the database cannot be opened by the agent. Part A also reports, ungraded, whether `api.anthropic.com:443` still connects (the provider path must keep working).

It never calls `/api/autopilot/stop`, which the ordinary credential is allowed to use. The auth hook answers 403 before any handler, so a refused call changes nothing; the before and after digest checks that. What it leaves on the host: one transient scope in `aos-agent`'s manager (bounded at 300 s), journal and sudo log lines, one plane log line per refused request, and, only if `/var/lib/aos/worktrees` is empty, a `g0probe-<epoch>` directory it removes on exit.

## Run it (plane user, on the host, no window open)

```sh
R=~/workspace/personal/ai-control-plan-operator
git -C "$R" fetch -q origin main
git -C "$R" rev-parse --short FETCH_HEAD
bash <(git -C "$R" show FETCH_HEAD:scripts/probe-g0-provider-isolation.sh) <(git -C "$R" show FETCH_HEAD:setup/run-as-agent)
```

Set `AOS_WORKSPACE` or `AOS_PORT` if the workspace is not `~/.agent-plane/personal` or the plane is not on 4176. Exit code 0 is PASS, 1 FAIL, 2 BLOCKED. Paste the whole output. A PASS needs zero `FAIL` and zero `WARN` lines in part A and zero `FAIL` lines in part B. A timeout on a loopback or private address is the egress table's drop, and counts as refused.

## Container drive (2026-12-10, before the host run)

In a cloud container with a stub `run-as-agent` (the real file with `systemd-run` replaced by a plain `exec`, so no scope and no `RuntimeMaxSec`), the real sudo rule, the repo's `aos-agent-net.nft` loaded, uid 1002 for `aos-agent`, a plane home of mode 0750, `FAKE-*-not-real` login and token files, and the real API at main running as the plane user on 4176:

- PASS: part A 32 pass, 0 fail, 0 warn (every file `EACCES`, every listener dropped, the Anthropic control connected); part B 21 pass, 0 fail (403 and 401 on all ten routes, digest unchanged).
- Negative control: with the egress table deleted and the home, `~/.claude` and the Claude login opened to others, the probe printed FAIL with 14 failing lines (files opened, plane API and listeners connected).

Not shown by the container: IPv6 (the container has none, so `::1` returned `EAFNOSUPPORT`), DNS for `example.com`, the real wrapper's scope, and the host's actual file modes. That is what the host run is for.

## What a pass does and does not show

It shows that a process started the way the plane starts a provider, today, cannot open the named secrets, cannot reach the plane or any host listener, and that the plane refuses every operator route to the ordinary credential. It does not show what a provider can send to Anthropic (the allowed destination), that no secret reaches the agent through a task's own content, or that filesystem unix sockets are unreachable (G21 reports those as info).
