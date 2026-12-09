# G15 acceptance capacity on OCI

December 9, 2026. This is a read-only look at the [successful #404 run](g15-first-loop.md#g15-second-run-full-gate-acceptance-pr-404)
and the host samples taken during it. No commands were replayed on OCI.

## Recorded commands

| Command | Wall time | Scope CPU time |
|---|---:|---:|
| `pnpm install --offline --frozen-lockfile` | 1m 06.544s | 11.804s |
| `pnpm typecheck` | 6m 13.925s | 2m 54.943s |
| `pnpm lint` | 1m 44.065s | 47.866s |
| `pnpm test` | 44m 08.787s | 23m 50.610s |
| Documentation check | 0.078s | no scope CPU figure captured |

Wall time comes from the persisted command timestamps. Scope CPU comes from the corresponding
systemd scope's settlement messages, including child processes. The test scope used about 54%
of one CPU over its lifetime. The Vitest parent figure in the original write-up omits the
workers. The test finished 51.213 seconds below its configured limit. End-to-end acceptance
took about 53m 26s.

The install linked 442 packages from the prepopulated store and reported zero downloads.
One linked workspace run measures that store state. A fresh snapshot with the same primed
store and a repeat with warm filesystem cache would measure the range without changing the
offline rule. An empty store belongs in a preflight refusal test.

The retained test tail is capped at 8,192 bytes. It retains one final Vitest duration of 43.18s
for two test files, with no reliable per-package mapping or complete timeline. The root script
dispatches the deterministic package scripts through `pnpm -r --if-present test`, and the preceding
typecheck separately runs package typechecks. Current evidence cannot attribute time to duplicate
transformation, compilation or fixture setup.

## Host samples inside the test interval

The reference host had one online aarch64 CPU and about 5.8 GiB RAM. The sysstat deltas below
cover 09:20–09:50 UTC inside the 09:13:38–09:57:47 test interval. These are whole-host readings.

| Sample | Observed |
|---|---|
| CPU | 0.62% idle, 6.10% steal, 0.89% I/O wait on average |
| CPU pressure | Some tasks were waiting for CPU for 91.41% of the measured interval |
| Runnable demand | Run queue 5, 5, and 2 on the three samples |
| Memory | Available memory 3,598,712–4,364,292 KiB; about 1.1 GiB swap resident on average |
| Swap activity | 20.13 pages in and 26.49 pages out per second on average |
| I/O pressure | Some I/O stalls 7.43% and full I/O stalls 0.90% of the interval |

The host was heavily CPU-contended. The test scope and aggregate samples do not identify which
processes competed with it or what fraction of the wall time a larger host would recover.
Memory and I/O pressure were also present. There is no representative-load margin yet.

## Cloud emulation of the acceptance limits

December 9, 2026, at `5081995`, in a four-core x86 cloud container (cgroup v1), nothing run on OCI.
The root `pnpm test` ran with the scope's own limits: one CPU (`cpuset`) and a 1500 MB memory cap.

| Run | Wall time | Notes |
|---|---:|---|
| `apps/api`, four cores | 259 s | 184 files, 2,777 tests, 85 skipped |
| `apps/api`, one core | 820 s | collect 162 s, tests 615 s |
| Root `pnpm test`, one core, 1500 MB cap | 1,075 s | 86% of the core busy, peak 951 MB, no cap hits |
| `apps/api`, one core, `unshare --net` with only `lo` | 774 s | no added waiting; 495 failures were this container's loopback git helper, not the namespace |

`apps/api` is 76% of the root suite (822 s), `apps/cli` 166 s, every other package under 25 s.
No single test dominates: 30 tests over one second add up to 83 s.

Reconciling with the OCI run: the box spent 1,431 s of scope CPU time where the cloud run spent
911 s of busy CPU, so the Neoverse-N1 core is about 1.6 times slower per CPU second. The test scope
got only 54% of its one CPU over 44 minutes, which is a second factor of about 1.6. Together they
explain the 2.5 times gap (1,075 s against 2,649 s). So the suite is CPU-bound; the earlier
"not CPU-bound" reading used the Vitest parent process, which is idle while forked workers run.
The contention in the host samples above (steal, run queue, swap) is what to remove or measure
next. A read-only idle snapshot taken later (load 0.03, no memory or I/O pressure, 0.6% lifetime
steal) shows the host is quiet between runs, so the competing load is present during acceptance
only. Do not run other heavy work on the box during a full-gate acceptance.

Timeout guidance, kept with the measured margin: a full-gate item should set `pnpm test` to
`timeoutSec: 5400` (2.0 times the 2,649 s measured) and open a window of at least 120 minutes
(about 53 minutes of acceptance was measured, so 5400 s plus typecheck, lint and install fits).
Commands, assertions and the offline rule stay unchanged. Re-measure on the box with no competing
load before shortening it.

## Next measurement

1. On a disposable Linux host, run the reviewed checkpoint through the unmodified acceptance
   executor with a primed frozen store. Capture package script boundaries and Vitest summaries
   locally, with per-command wall time, process-tree CPU, peak memory, pressure and disk I/O.
   Keep only timing and outcome aggregates from the run.
2. On a comparable one-CPU host, compare the defaults with lower workspace and worker
   concurrency. Keep test assertions, package selection, native verification gates and deadlines
   fixed. Record the process tree and repeated transformations or setup before proposing any
   change. Compare a cold workspace with a warm cache using the same offline store.
3. Repeat under representative competing load and compare against a larger disposable host.
   Record worst observed and typical margins, resource pressure and the count of timeouts.
   Keep one active acceptance at a time on the reference host pending this comparison.
   Coordinate an OCI measurement with the owner before running a load on it. Send any specific
   flaky unit-test diagnosis to the Codex reliability thread.

## Repeat the read-only extraction

Read command timing, status and timeout without returning command output or task content.

```sql
SELECT json_extract(value, '$.startedAt'), json_extract(value, '$.endedAt'),
       json_extract(value, '$.timeoutSec'), json_extract(value, '$.exitCode')
FROM acceptance_runs, json_each(commands_json)
WHERE acceptance_runs.id LIKE 'acr_4e10403b%'
ORDER BY CAST(json_each.key AS INTEGER);
```

Compare the journal's `Consumed … CPU time` messages for that run's acceptance scopes with
the corresponding timestamps. Read the retained daily sysstat file on the same host.

```sh
sar -u -s 09:13:38 -e 09:57:47 -f /var/log/sysstat/sa09
sar -r -S -W -q -b -s 09:13:38 -e 09:57:47 -f /var/log/sysstat/sa09
sar -q CPU -s 09:13:38 -e 09:57:47 -f /var/log/sysstat/sa09
sar -q IO -s 09:13:38 -e 09:57:47 -f /var/log/sysstat/sa09
```
