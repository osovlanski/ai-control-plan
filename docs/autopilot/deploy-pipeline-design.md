# Deploy pipeline design: from GitHub to the OCI box

Status: **PROPOSED, design only (2026-12-15), revised 2026-12-23 (section 11: the merge into `main`
as the approval, under live workspace admission).** Where section 11 differs from sections 5 to 8, section 11
wins, section 12 describes what is built, and section 13 the merge that needs no click. Nothing here is installed or enabled on the box. No OCI host was
read for this document; it was written in a cloud container from the repository and the project's
notes. Every claim about the live box is marked **unverified** unless a repo doc states it, and the
repo doc is named. Manual deploys continue unchanged until the owner moves a phase forward
(`daily-readiness.md` section 2 and the manual command sheet the owner used on 2026-12-15).

Scope: the Plane (`apps/api`) and its web build (`apps/web/dist`) in the operator checkout on the
reference host. Cockpit, the notifier, the `aos` CLI install, root-owned files under `setup/` and
the public gateway are out of scope (section 9).

## 0. Summary

- **Recommendation: option A, a pull-based deploy that runs on the box.** The box fetches an
  approved commit over the HTTPS egress the plane user already has. Nothing in GitHub holds a
  credential for the box, and nothing on the internet can start a deploy.
- **The approval is itay's.** Phase 1: itay types one command on the box. Phase 2 (optional): an
  SSH-signed `deploy/*` tag made on itay's own device, checked on the box against a root-owned
  allowed-signers file. A GitHub button, a release or an unsigned tag is **not** an approval,
  because the plane's own GitHub token (D-3, `contents:write`) can create refs.
- **B (Actions pushing over SSH or Tailscale) is rejected** because it puts a box credential in
  GitHub. **C (a self-hosted runner on the box) is rejected** because the repository is public, and
  GitHub's own guidance is that self-hosted runners should almost never serve public repositories.
- **Guard rails:** refuse during a window (or within 60 min of one), with a non-final attempt, an
  active task or a populated agent slice; back up first; send any migration, lockfile, `setup/`
  or install-config change to a human; `scripts/verify-deploy.sh` plus a soak is the pass/fail gate;
  roll back automatically to the previous SHA; write a deploy record every time, refusals included.
- **Rollout:** phase 0 adds verification in CI only (no box contact). Phase 1 is an owner-triggered
  deploy script on the box. Phases 2 and 3 are optional and each needs its own go.

## 1. What exists today

| Fact | Source | Status |
|---|---|---|
| Plane unit `agent-plane-operator.service` (user unit of the plane user), run from the checkout `~/workspace/personal/ai-control-plan-operator`; DB `~/.agent-plane/personal/agent-plane.db`; backups in `~/.agent-plane/personal/backups/`; deploy records in `~/.agent-plane/personal/deployments/` | `daily-readiness.md` ("as observed on 2026-12-09") | repo doc |
| Local API port 4176, boot about 35 s | `runbook.md` sections 0 and 8 | repo doc |
| Maintenance sequence: back up, preflight (no non-final attempt, no open window, clean checkout), detach to `origin/main`, install with the pinned pnpm, build web, restart, verify, record; rollback = previous SHA, plus the DB copy if a migration ran | `daily-readiness.md` section 2 | repo doc |
| Migrations apply on boot, forward only, recorded in `schema_migrations`; no down migrations | `apps/api/src/db/index.ts` | code |
| `aos-backup.service` / `.timer` installed and working, with an off-host hook | `runbook.md` "Not built yet", `daily-readiness.md` checks 4 and 6 | repo doc |
| Egress table S1 limits **only** `aos-agent` to Anthropic's ranges; the plane user's HTTPS egress is unaffected | `least-privilege-plan.md` status and section 5 ("plane user … unaffected") | repo doc |
| Sudo narrowing S2: the plane user has no blanket NOPASSWD; only the two wrappers and `aos-status` run without a password | `least-privilege-plan.md` status and section 3 | repo doc |
| The plane holds a GitHub token with `contents:write` and `pull_requests:write` (D-3) in `~/.agent-plane/personal/github-token` | auto-copilot plan section H; `project-memory-log.md` P0-6 box setup | repo doc |
| `scripts/verify-deploy.sh`: read-only, exit 0 PASS / 1 FAIL / 2 BLOCKED; sections 1, 2 and 4 need no host access | `runbook.md` section 8, the script header | repo (merged #492) |
| `osovlanski/ai-control-plan` is a **public** repository | GitHub API, read 2026-12-15 | checked |
| Branch protection and rulesets on `main` and on tags | API answered 403 to this session | **unverified** |
| The operator checkout's `origin` URL (HTTPS or SSH), the git version, whether `sqlite3` is installed, the pinned pnpm path `~/.local/lib/agent-plane-operator/bin` | the owner's command sheet of 2026-12-15 (not in the repo) | **unverified** |
| The host has one CPU | project notes only | **unverified** |
| DB file modes set by an `ExecStartPre` hook in the unit | project notes only | **unverified** |
| CI: `.github/workflows/ci.yml` runs install, typecheck, lint, build, deterministic tests and integration legs on every PR and on pushes to `main`; the stable check name is `check` | the workflow file | repo |

## 2. What a deploy is, security-wise

Deploying a commit means **running that commit's code as the plane user**. The plane user owns the
SQLite database, the bearer credential file, the operator secret's hash, the GitHub write token and
the remote listener behind Tailscale. The agent boundary (auto-copilot plan section C.0) keeps
`aos-agent` away from all of that, but it does nothing against code the plane itself runs.

So the pipeline cannot make a malicious merged commit safe. What it decides is:

1. **Who can cause a deploy** and of which commit (the approval gate).
2. **What extra credential exists** for the deploy and who can steal it (the trust surface).
3. **What happens when the new code is bad** by accident (guard rails, rollback).

Attackers and failures considered:

| # | Source | Example |
|---|---|---|
| T1 | A compromised GitHub account session or a GitHub-side compromise | someone approves an environment, creates a release or pushes a tag in itay's name |
| T2 | A compromised workflow, action or Actions secret | a merged PR edits a workflow, or a third-party action is hijacked |
| T3 | The plane's own GitHub token | an autopilot bug or a hostile model output makes the plane create a ref |
| T4 | A fork pull request | a stranger opens a PR against the public repo |
| T5 | A bad but honest commit | it boots badly, breaks the web, or needs a config key the box lacks |
| T6 | A dependency change | a new package's install script runs as the plane user |

## 3. Options

### A. Pull-based deploy on the box

A script on the box (`aos-deploy`, run as the plane user) fetches an approved commit from the
public repository over HTTPS, checks it, and runs the maintenance sequence with guard rails.
Phase 1 starts it by hand; phase 2 may start it from a user timer.

- **Credential and trust surface.** No new credential. The repository is public, so the fetch is
  anonymous HTTPS (`git fetch https://github.com/osovlanski/ai-control-plan <ref>`), whatever
  `origin` is set to. The CI status check is read from the public REST API, also anonymously
  (rate limit 60 requests an hour, which is plenty). Nothing outside the box can reach in.
- **Egress and sudo fit.** Fits both as they are. The plane user's HTTPS egress is not limited by
  S1. Every step (git, pnpm, build, `systemctl --user restart`, the backup unit, a read-only
  `sqlite3`) runs as the plane user without sudo, so S2 is untouched. A change under `setup/`
  needs root and is therefore always a human deploy (section 6.3).
- **Blast radius if CI or the repo is compromised.** A compromised CI (T2) can only make a check
  green; it cannot start a deploy or reach the box. A compromised GitHub account (T1) or the
  plane's token (T3) can push a commit or a tag, but in phase 1 nothing deploys without itay at the
  box, and in phase 2 nothing deploys without a signature from a key that is not on GitHub or on
  the box. A malicious commit that itay himself approves is not stopped (section 2).
- **Owner approval.** Phase 1: itay runs `aos-deploy <sha>` in his own SSH session and answers the
  confirmation, which shows the commit range and its class. Phase 2: itay creates an SSH-signed
  annotated tag `deploy/<yyyymmdd>-<n>` on his device and pushes it; the box verifies it with
  `git verify-tag` against `/etc/aos/deploy-allowed-signers` (root-owned, written once by itay).
- **Window and attempt refusal.** The script reads the plane's database read-only, exactly as the
  daily check does, and refuses on the conditions in section 6.1. It checks again just before the
  restart.

### B. GitHub Actions pushing to the box over SSH or Tailscale

A workflow job in a protected GitHub environment (required reviewer: itay) connects to the box and
runs the deploy there.

- **Credential and trust surface.** A new long-lived credential stored in GitHub: an SSH private key
  for a box user, or a Tailscale auth key or OAuth client that joins the runner to the tailnet. For
  SSH, the box must accept inbound SSH from GitHub's runner address ranges (very broad cloud
  ranges), or the runner must join the tailnet. A tailnet runner can reach whatever the tailnet ACL
  allows, which today includes the plane's remote listener and SSH (**unverified**: the ACL was not
  read).
- **Egress and sudo fit.** Egress is unchanged, but **ingress grows**: a new inbound path or a new
  tailnet member. To restart the plane's user unit the key must log in as the plane user, the most
  privileged non-root user on the box. A `command="aos-deploy …"` forced command in
  `authorized_keys` narrows it, but the key still authenticates as that user. No sudo change.
- **Blast radius if CI or the repo is compromised.** T1 and T2 become box access: whoever can
  approve the environment, or change a workflow that references it, or hijack an action used in the
  job, gets the key's authority. Environment secrets are released only after the approval and only
  to jobs that reference the environment, which helps against T4, not against T1 or T2. If the
  forced command is bypassed, that is a shell as the plane user.
- **Owner approval.** GitHub environment with required reviewer itay and "prevent self-review" off
  (single owner). The approval is a click in GitHub, so it is exactly as strong as itay's GitHub
  session (T1). To be safe against T1 the box would still have to verify a signed tag, at which
  point B is A plus an inbound credential.
- **Window and attempt refusal.** Only on the box (the job would call the same script), so B adds
  nothing here.

### C. A self-hosted Actions runner on the box

- **Credential and trust surface.** The runner registers with GitHub and keeps an outbound
  long-poll connection; its registration token lives on the box. It runs **any** job routed to its
  labels, as its Unix user, with code from the workflow at the triggering ref. It updates itself
  from GitHub.
- **Egress and sudo fit.** The outbound connection fits the plane user's egress. If the runner is
  the plane user, every job has the plane's full authority. If it is a separate user, restarting
  the plane's user unit needs a new sudo or polkit rule, which undoes part of S2.
- **Blast radius.** The worst of the three. GitHub's security guidance says self-hosted runners
  should almost never be used for public repositories, because anyone can open a pull request and
  compromise the environment ([Secure use reference](https://docs.github.com/en/actions/reference/security/secure-use),
  read 2026-12-15). T2 and T4 both become code execution on the production box.
- **Owner approval.** Environment approval as in B, with the same weakness against T1.
- **Window and attempt refusal.** Same script as A, but it would run inside a job that already
  executes repository code before the check.

### Comparison

| | A. Pull on the box | B. Actions push | C. Self-hosted runner |
|---|---|---|---|
| New credential | none | box key or tailnet key in GitHub | runner registration on the box |
| New inbound path | none | SSH from GitHub, or a tailnet member | none (outbound poll) |
| Fits S1 egress / S2 sudo unchanged | yes / yes | yes / yes, with a forced command | yes / no, if the runner is a separate user |
| CI compromise (T2) reaches the box | no | yes | yes |
| GitHub session compromise (T1) deploys | no (phase 1: itay at the box; phase 2: signature) | yes, unless the box also verifies a signature | yes |
| Plane token (T3) deploys | no | no | possibly (it can push a workflow change to a branch) |
| Fork PR (T4) runs on the box | no | no | possible; GitHub advises against it |
| Works from the phone | no in phase 1 (needs SSH or a Remote Control session); phase 2 needs the signing device | yes | yes |
| New moving parts | one script, later a timer | workflow, environment, key or tailnet node | runner service with self-update |

## 4. Recommendation

Choose **A**. It adds no credential and no inbound path, fits S1 and S2 as installed, and is the
only option where neither a CI compromise nor a GitHub session compromise can deploy. Its cost is
that the approval needs itay at a terminal (phase 1) or a signing device (phase 2), not a phone tap.
That matches the current rule that the box changes only with itay's hands on it.

GitHub Actions keeps a role: it **verifies** (phase 0) and its `check` result is one of the
conditions the box reads. It never holds a box credential.

## 5. The approval gate

| Phase | What counts as approval | What does not |
|---|---|---|
| 1 | itay runs `aos-deploy <sha>` in his own terminal on the box and types `yes` at the confirmation | a Claude thread running it on his behalf without his typed go in that thread; any GitHub object |
| 2 | an annotated `deploy/*` tag, SSH-signed by a key listed in `/etc/aos/deploy-allowed-signers`, whose commit is an ancestor of `origin/main` and has CI `check` = success | an unsigned tag; a tag signed by a key that is only registered on GitHub; a GitHub release or environment approval; anything the plane's token can create |

Every phase also requires, checked on the box:

- the commit is reachable from a freshly fetched `origin/main` (`git merge-base --is-ancestor`), so
  only merged code deploys, and the D-10 rule on who merges carries over (section 13);
- the `check` check run for that exact SHA concluded `success` (public REST API, anonymous);
- the commit is newer than what is deployed (no silent downgrade; a rollback is its own command).

Why a signature and not "a tag exists": the plane's GitHub token can create refs (T3), and a GitHub
session can be phished (T1). The signing key lives on itay's own device, the allowed-signers file is
root-owned on the box (installed with the password, like the wrappers), and neither GitHub nor the
plane process can add to it. A tag ruleset on GitHub that limits who may create `deploy/*` is a
useful second layer, but it is not the gate (its state is **unverified**; the API refused this
session).

## 6. Guard rails

The order below is the script's order. Each step writes into the deploy record (6.8). Any refusal
or failure before the restart leaves the running plane untouched.

### 6.1 Refuse to run

Read with `sqlite3 "file:$DB?mode=ro"`, which needs no credential and is safe while the plane runs
(`daily-readiness.md`). Table and column names below are from the migrations on main; the box
schema is **unverified** but matches when the deployed SHA has the same migrations.

| Condition | Read | Why |
|---|---|---|
| A window is open, or opens within 60 minutes | `autopilot_windows` with `opens_at <= now+60m and closes_at > now` | the Daily Driver must not be restarted under it; 60 minutes covers install, build, soak and a rollback on a slow host |
| A non-final attempt exists | `autopilot_attempts where final_at is null` | the runbook's stuck-attempt rule; a restart mid-attempt is the G3 crash path, not a deploy |
| An interactive task is active | `tasks where state in ('ROUTING','RUNNING','HANDING_OFF','WAITING_RESOURCE','LIMIT_PAUSED')` | a restart would cut a session the owner may be watching. `WAITING_INPUT` does not block: old ones linger for days |
| The agent slice is populated | `cgroup.events` of `aos-agent`'s `user-<uid>.slice`, as `host-admission.ts` reads it | a process is still running as the agent |
| A restore is pending | `GET /api/autopilot/restore` needs a credential, so read the `restored_at.json` marker instead | a restore must be reconciled by hand first |
| A freeze is set | the file `~/.config/aos/deploy-freeze` exists | itay's off switch, no edit needed |
| The last automated deploy rolled back twice in a row | the deploy record index | stop and wait for itay |
| Another deploy holds the lock | `flock` on `~/.agent-plane/personal/deployments/.lock` | one deploy at a time |
| Free disk below a floor | `df` on the home filesystem | install and build need room; the backup needs room |

The same window, attempt, task and slice checks run **again immediately before the restart**. If
anything changed, the script stops without restarting and rolls the checkout back (6.7).

### 6.2 Preflight

- The checkout is clean (`git status --porcelain` empty) and `HEAD` equals the last PASS record.
  A difference means someone changed the box by hand: refuse.
- The unit is `active` with the expected `NRestarts`.
- The config the new code will read passes `pnpm config:check` (run from the new checkout, against the
  live `~/.agent-plane/<workspace>/config.yaml`). A refusal stops the deploy before the restart. The
  2026-12-15 operator crash was a config the plane refused at boot (a duplicate key); the check loads it
  with the same loader and `*ConfigProblems` checks as boot, opens no database and starts nothing. It
  runs again immediately before the restart (6.1), so a config edited during the deploy is caught.
- Fetch `origin/main` and the target over anonymous HTTPS; check ancestry, CI `check` and, in
  phase 2, the tag signature (section 5).

### 6.3 Classify the change; some classes need a human

`git diff --name-only <deployed> <target>` decides the class. **Automated deploys take only the
`auto` class.** Every other class stops before the backup with a message that names the paths and
points to the manual sequence.

| Class | Paths or signal | Reason |
|---|---|---|
| `migration` | `apps/api/src/db/migrations/**`, except new files that only add tables (section 12.4) | forward-only; rolling back the code then needs a DB restore and a stopped plane |
| `deps` | `pnpm-lock.yaml`, any `package.json`, `pnpm-workspace.yaml` (`onlyBuiltDependencies`, `patchedDependencies`), `patches/**`, `.npmrc` | new install scripts run as the plane user (T6); a changed pnpm or Node pin |
| `host` | `setup/**` | needs root (`aos-setup` with the password); the box copy of a wrapper never updates from git |
| `contract-major` | the major of `CONTROL_PLANE_API_VERSION` changes | Cockpit consumes the API and checks versions; a major bump needs the Cockpit side too |
| `guard` | `scripts/verify-deploy.sh`, `scripts/deploy-classify.mjs`, `scripts/deploy-gate.mjs` or the deploy script itself | the installed copies are what run; a change here is a reinstall by itay, not a deploy |
| `ci` | `.github/**`, `scripts/deploy-readiness.sh` (added 2026-12-23) | the CI checks are part of the approval (section 11.4); a merge that edits the checks that judge it cannot approve its own deploy |
| `auto` | anything else | |

A config key that the new code needs and the box lacks cannot be detected from paths. The health
gate catches a failed boot; a refused autopilot start (`settings` in `GET /api/autopilot`) shows in
the next morning report. That is a residual (section 10).

### 6.4 Backup

`systemctl --user start aos-backup.service`, wait for it, then read its journal for
`"integrity": "ok"` and `off-host copy done`, as in daily check 4. Record the file name and sha256.
No backup, no deploy. For the `auto` class the backup is insurance only: rollback never restores the
database, because no migration ran.

### 6.5 Install and build without touching the live tree (phase 2 target)

Phase 1 copies the proven manual flow: detach the operator checkout to the target, `pnpm install
--frozen-lockfile` with the pinned pnpm under `env -i`, then `pnpm --filter @agent-plane/web build`.
Two weaknesses of the in-place flow:

- the running plane serves `apps/web/dist` from disk, so the new web is live for a few minutes
  before the new API restarts behind it;
- a failed install or build has already changed the live checkout, so a rollback must rebuild.

Before phase 2 (unattended), move to **release directories**: each SHA is checked out, installed and
built in `~/workspace/personal/aos-releases/<sha>/`, and the operator path becomes a symlink that is
switched atomically just before the restart. Rollback is then a symlink switch and a restart, with
nothing to rebuild. Keep the last three releases. This changes the unit's working directory and
the paths in `daily-readiness.md`, so it is a host change for itay to approve (section 8).

### 6.6 Restart and the pass/fail gate

1. Second refusal check (6.1), then `systemctl --user restart agent-plane-operator.service`.
2. `OP=<checkout> bash <installed copy of>/verify-deploy.sh <target sha>` with `WAIT=90`. Exit 0 is
   required; exit 1 or 2 is a failure. Run the **installed** copy, never the one from the target
   commit, so a commit cannot weaken its own gate.
3. `MARKERS` must not be release-specific UI strings, which go stale with the next UI change.
   Phase 1 adds a build stamp: the web build writes the commit SHA into the bundle (or a
   `dist/build.json`), and `MARKERS` is that SHA. Until then, `MARKERS` is set per deploy.
4. `schema_migrations` row count is unchanged (the `auto` class has no migration).
5. Soak: after 120 s, `NRestarts` is still 0 and the journal has no error-level lines since the
   start.
6. If the autopilot `status` is `running`, a heartbeat row with `ok=1` lands within one interval
   (daily check 3). Advisory in phase 1, required in phase 2.

The phone test stays manual (`runbook.md` section 8): the deploy can pass without it, and itay
checks the phone when he next uses it.

### 6.7 Automatic rollback

Trigger: any failure from the install onward (install, build, a second-check refusal, the gate in
6.6). Steps:

1. Phase 1 (in place): stop nothing yet; check out the previous SHA, install, build; restart only if
   the restart had already happened. Phase 2 (release directories): switch the symlink back, then
   restart if needed.
2. Run the same gate against the previous SHA.
3. Record `ROLLED_BACK` (gate passed on the previous SHA) or `ROLLBACK_FAILED`.

Never restore the database automatically. If the gate fails on the previous SHA too, the cause is
not the new commit (host, config or data): leave the plane on the previous SHA, write
`ROLLBACK_FAILED`, set the freeze file, and notify itay (6.9). A database restore stays the
manual `restore-runbook.md` path.

### 6.8 Deploy record

One directory per run, matching the existing ones:
`~/.agent-plane/personal/deployments/oci-operator-<UTC stamp>/README.md`, plus one JSON line per run
in `deployments/index.jsonl` for later reports. Fields:

- verdict: `PASS`, `REFUSED`, `FAIL` (before restart, nothing changed), `ROLLED_BACK`,
  `ROLLBACK_FAILED`;
- trigger: `owner-cli` or `signed-tag`, the tag name and the signer's key fingerprint;
- previous SHA, target SHA, `git log --oneline` of the range, the class and the paths behind it;
- the refusal checks with their values, both times;
- backup file name and sha256;
- install and build exit codes and durations;
- the verify-deploy output and exit code, migrations count before and after, `NRestarts` after the
  soak;
- the rollback steps and their result, when there were any.

No secret, credential, token, check URL or tailnet name goes into a record (the rules of
`PROJECT_MEMORY.md` apply to records too).

### 6.9 Notification

Phase 1 needs none: itay watches the terminal. Phase 2 must tell itay every outcome other than
`REFUSED`-by-window. The existing ntfy notifier is root-installed and reads a plane credential, so
the deploy should not reuse its files; it needs its own ntfy topic name in a 0600 file of the plane
user. That is an owner decision (section 8).

## 7. Phased rollout

Each phase needs its own go from itay. A phase that fails its exit check is rolled back to the
previous one; manual deploys stay available throughout.

### Phase 0: verification in CI only (no box contact)

Status: **built** (2026-12-16): the workflow, `SECTIONS`, the build stamp (it landed here, not in
phase 1) and `scripts/deploy-classify.mjs`. How to read and run it: `runbook.md` section 8a. The
exit criterion below is still open.

- A new workflow `deploy-readiness.yml`, `permissions: contents: read`, no secrets, on push to
  `main` and on `workflow_dispatch` with a SHA.
- It installs, builds the web, boots a scratch plane on loopback with a temporary home (as in the
  restore drill of `daily-readiness.md` section 3; **the exact boot in Actions is untested**), and
  runs `verify-deploy.sh` sections 1, 2 and 4. Sections 3 and 5 need systemd and Tailscale, so the
  script gets a `SECTIONS` setting (default: all, so the box behaviour is unchanged).
- It prints the class of `main` against the newest `deploy/*` tag (or the parent commit while there
  is none) in the job summary: `auto`, or the human classes and their paths.
- Code changes: the workflow, `SECTIONS` in `verify-deploy.sh`, the build stamp (6.6 step 3), and a
  shared classifier script that the box will reuse. Gate: the normal PR gate.
- Exit: ten consecutive pushes to `main` with a green `deploy-readiness` run, and its class matches
  what itay would have decided by hand.

### Phase 1: owner-triggered pull deploy on the box

- `setup/aos-deploy` in the repo, reviewed like the wrappers. itay installs it with
  `sudo ./aos-setup` (password), to `/usr/local/lib/aos/aos-deploy` with a copy of
  `verify-deploy.sh` and the classifier beside it. Root-owned, executable by the plane user, so
  neither the plane process nor a deployed commit can rewrite the guards.
- itay runs `aos-deploy <sha>` (or `aos-deploy --dry-run <sha>` for the checks and the class only)
  over SSH. Only the `auto` class proceeds. Everything else prints the manual steps.
- A Claude thread may prepare the command, but the run is itay's, in his session (the project rule
  that relayed approvals do not count still applies).
- Exit: three consecutive `PASS` records, one deliberate `ROLLED_BACK` drill (deploy a commit whose
  web build fails, on a day with no window), and records that match the manual template.

### Phase 2 (optional): signed tags and a timer

- itay makes an SSH signing key on his own device and gives the public half; it goes into
  `/etc/aos/deploy-allowed-signers` (root-owned, once, with the password).
- Release directories (6.5) replace the in-place checkout.
- A user timer `aos-deploy.timer` polls every 15 minutes, daytime only (outside D-4's
  23:00 to 07:00 window), for the newest signed `deploy/*` tag that is newer than what runs. It
  runs the same script in `--from-tag` mode. Refusals by window are silent; every other outcome
  notifies (6.9).
- itay's flow: merge, wait for `check`, then on his device
  `git tag -s deploy/20261216-1 <sha> -m "<why>" && git push origin deploy/20261216-1`.
- Exit: two weeks with no unexpected outcome.

### Phase 3 (optional, later): migrations

Only after phase 2 is stable and after a drill on a scratch plane: a `migration` class deploy that
stops the plane, backs up, deploys, and on failure restores that backup with
`restore-runbook.md` section 2 before starting the previous SHA. A restore stops the autopilot by
design (`stop_reason: restored`), so even a successful automatic rollback leaves work for itay. Not
proposed now. Migrations that only add tables need none of this and are built: section 12.4.

## 8. What itay decides or does

Decisions:

1. **A, B or C.** Recommended: A.
2. **Phase 0 go**: one PR with the workflow, `SECTIONS`, the build stamp and the classifier. No box
   contact.
3. **Phase 1 go**: install `aos-deploy` with `aos-setup` (root-owned, as recommended) or as a plane
   user file in `~/.local/bin` (no password needed, but a plane compromise or a bad commit could
   rewrite the guards).
4. **The refusal margin** before a window (recommended 60 minutes) and the list of task states that
   block (recommended in 6.1).
5. **Phase 2 go**, separately: release directories (moves the unit's working directory), the timer
   and its hours, and the notification topic.

Actions only itay can do:

- Read-only box checks before phase 1 (nothing changes): `git --version` (SSH-signed tag
  verification needs git 2.34 or newer), `git -C <operator checkout> remote -v`, `command -v
  sqlite3`, the pinned pnpm path, `df -h ~`, and `systemctl --user cat agent-plane-operator.service`
  for the working directory and any `ExecStartPre`.
- Run `aos-setup` with his password to install the script, and later the signers file.
- Create and keep the signing key (phase 2). It must not be the key GitHub holds for his account,
  and it must not be on the box.
- Optionally add a GitHub tag ruleset so only he can create `deploy/*` tags (second layer only).
- Run the phase 1 rollback drill.

## 9. Out of scope

- Merging. The pipeline deploys what was merged. Who may merge is D-10 (changed 2026-12-24, section 13).
- Cockpit (`cockpit-dashboard.service`), the notifier in `/opt/aos-notifier`, the `aos` CLI install,
  and anything under `setup/` that lands outside the checkout. They keep their manual paths.
- Migration deploys before phase 3, except those of section 12.4, and any automatic database restore.
- The public gateway from #373. It must not be deployed or exposed before the V1.1 redesign.
- Inbound access of any kind, a self-hosted runner, and any credential for the box held by GitHub.
- More than one host, blue/green across hosts, or a staging box.
- Changes to the agent boundary (auto-copilot plan section C.0), the sudoers files or the egress
  table. This design needs none of them; installing the script uses the existing `aos-setup` path.

## 10. Residual risks

- **A malicious commit that itay approves** runs with the plane's authority. No pipeline closes
  this; review before merging and before signing is the control.
- **Dependency install scripts.** The `deps` class keeps lockfile changes manual, but the manual
  path still runs them. Pinning `onlyBuiltDependencies` (already two packages) limits which ones.
- **Undetectable config needs.** A commit that needs a new `config.yaml` key passes the path
  classifier. A boot failure is caught by the gate; a degraded autopilot start shows up later.
- **A race with a new task.** An interactive task can start in the seconds between the second
  check and the restart. The plane's recovery handles a restart, but the session is cut.
- **The anonymous CI read trusts GitHub's answer.** In phase 2 the signature is the gate; the CI
  read is a convenience check.
- **One CPU (unverified).** Install and build slow the running plane for a few minutes. Deploys run
  only outside windows, so this costs latency, not correctness.
- **Every claim in section 1 marked unverified** must be re-read on the box before phase 1.

## 11. Revision 2026-12-23: the merge into `main` as the approval

itay asked on 2026-12-23 that approving a change into `main` deploy it to the box by itself, with no deploy
script typed there. This section says what that needs to be safe and what still stops for him. Nothing in
it is built or installed on the box. Slices are in 11.7.

### 11.1 What changed since 2026-12-15

- **Workspace admission is live** (`guarded: true` on `main` since #592; switched on in production on
  2026-12-23). A restart never opens or finishes a close (`runbook.md`, "Close and reopen the
  workspace"). `workspace close` and `reopen` need the owner's workspace secret, which itay types with
  `read -rs`. An automatic deploy must not hold that secret, so **it never closes or reopens the
  workspace**. It deploys only while the workspace is `open` and nothing runs, and a restart leaves the
  admission state as it was.
- **Upgrades go through `setup/aos-hold`** (root), per `first-upgrade-procedure.md`, "Later upgrades".
  The hold exists for exclusive control of the data: migrations, a restore, the first upgrade. The
  `auto` class has no migration and no dependency change, so its restart is the plain user-unit restart
  of section 6.6, with no root and no hold. Every class that needs the hold is a human class.
- **Phase 0 was red on `main` from #592** (`9f4fa86`, `76e36f4`): the scratch plane had no admission
  state, served diagnostics only, and `GET /` answered 503. `scripts/deploy-readiness.sh` now gives the
  scratch workspace the owner's one-time set-up (initialize, then reopen) when the build is guarded, as
  the first-upgrade rehearsal does. The ten-green count of the phase 0 exit restarts from that fix.
- **How often a merge would qualify.** Of the 283 merges into `main` from 2026-12-01 to 2026-12-23, each
  against its first parent, 251 classify `auto` under the classes of 6.3 without `ci`, and 236 with it.
  The rest are migrations (9), deps (11), host (11), guard (2) and CI (20); one merge can hit several.

### 11.2 The trigger stays a pull from the box

Option A stands. A user timer of the plane user, `aos-deploy.timer`, runs `aos-deploy --from-main` every
10 minutes inside the allowed hours (11.4). It fetches `origin/main` anonymously over HTTPS and reads the
public REST API anonymously. No GitHub workflow, secret, runner or inbound path is added. A merge goes
live within about one timer interval after its CI finishes.

### 11.3 What counts as the approval

| | M. The merge is the approval (asked for) | T. A signed `deploy/*` tag (section 5, phase 2) |
|---|---|---|
| itay's step | merge the PR | merge, then sign and push a tag on his own device |
| What the box checks | every first-parent commit from the deployed SHA to the target is a merge of a pull request into `main` whose `merged_by` is `osovlanski`, and no PR in the range has a head branch `os/*` (the Autopilot's publication branches) | `git verify-tag` against `/etc/aos/deploy-allowed-signers` |
| Who else can approve | anyone holding itay's GitHub session, **or the plane's own D-3 token** (11.3.1) | nobody without the signing key, which is on neither GitHub nor the box |

#### 11.3.1 The weakness of M, stated plainly

The D-3 token is a fine-grained token of itay's own account with `contents:write` and
`pull_requests:write`. GitHub cannot grant push without merge, and a merge made with that token shows
`merged_by: osovlanski`. Under M the plane could therefore approve its own deploy. Today the plane has no
merge code (no call to a merge endpoint in `apps/api/src` or `packages/` on 2026-12-23), D-10 keeps
the Autopilot from merging, and the agent boundary keeps `aos-agent` away from the token, so it would take a plane bug
together with a hostile model output reaching the plane user. That is unlikely, but nothing on the box can
tell such a merge from itay's. What shrinks it:

1. PRs from `os/*` branches (Autopilot work, written by agents) never deploy automatically: itay deploys them by hand.
2. A ruleset on `main` (owner action in GitHub, step 1 of 12.3; there was none on 2026-12-23): pull request
   required, required check `check`, no force push, no direct push. Not `readiness`: it runs on a pull
   request only for a few paths, so requiring it would block most of them. The box still requires both
   on the merge commit. The ruleset does not stop a merge made with the D-3 token; 1 and 3 cover that.
3. A 15-minute cooling-off after the merge with a notification ("deploying `<sha>` at HH:MM; to stop,
   `touch ~/.config/aos/deploy-freeze`"), so a merge itay did not make reaches his phone first.
4. Later: move D-3 to a separate bot account or a GitHub App, so its merges have another `merged_by`
   that the box refuses.

**Decided by itay on 2026-12-23: M with 1 to 3.** It is what he asked for and fits about 85% of merges.
T stays available as a stricter gate with the same box script.

### 11.4 Gates of an automatic deploy

All must hold, in this order. Every refusal leaves the running plane untouched and writes a record.

1. No freeze file, the lock is free, and the last automatic deploy did not roll back (one
   `ROLLED_BACK` stops automatic deploys until itay removes the freeze it sets).
2. The target is the head of a fresh `origin/main` and newer than the deployed SHA.
3. The approval check of 11.3 for the whole range, and the merge is at least 15 minutes old.
4. CI for the **exact target SHA**: the check runs `check` (ci.yml) and `readiness`
   (deploy-readiness.yml) both concluded `success`. Pending means try at the next tick. A failure, or a
   check that has not started an hour after the merge, means refuse and notify. Both workflows therefore run
   on every push to `main`, without a `paths` filter.
5. `deploy-classify` from the deployed SHA to the target is `auto`. The whole range counts, so one human
   merge holds every later merge until itay upgrades by hand.
6. The box is idle: nothing that the plane itself counts as outstanding (12.2); workspace phase `open` (read only from the database; `closing`, `closed`, sealed or
   unknown means the owner is at work: refuse without a notification); no non-final attempt; no active
   task (6.1); the agent slice is empty; no window open or opening within 60 minutes; no restore pending;
   enough free disk; between 08:00 and 22:00 box time, outside D-4's night window.
7. The live checkout is clean and its `HEAD` is the last `PASS` record. While the guarded switch is still
   a local edit in the live checkout, this refuses every deploy. The next manual upgrade removes the
   edit.
8. Install and build in a release directory (6.5) while the old release keeps serving, then
   `pnpm config:check` from it against the live config.
9. Backup (6.4), then the idle checks of 6 again, then the restart.
10. The installed `verify-deploy.sh` with `STAMP=require`, plus two admission checks: `GET /api/admission`
    is not 404 (the new build still enforces admission) and the phase is still `open`. Then the soak of
    6.6.
11. Any failure from 8 on: switch back to the previous release, restart, run the same gate, record
    `ROLLED_BACK` or `ROLLBACK_FAILED`, set the freeze file, notify. The database is never restored
    automatically. A rollback needs no restore: the `auto` class has no migration, or only one that adds tables (12.4).

### 11.5 What still stops for itay

| Signal | What the box does | Path |
|---|---|---|
| `migration` (anything more than new tables, section 12.4) | refuses, notifies with the paths | `first-upgrade-procedure.md`, "Later upgrades" (hold, close, reopen) |
| `deps`, `host`, `guard`, `ci`, `contract-major` | refuses, notifies | the manual upgrade; for `host` and `guard`, a reinstall with `aos-setup` first |
| an `os/*` PR, or a merge made neither by `osovlanski` nor by the ordinary lane (section 13) | refuses, notifies | manual |
| the new build answers 404 on `/api/admission` | rolls back | a deliberate unguard is a manual change |
| workspace not `open`, a window, active work | waits silently and tries again at the next tick | none |
| a rollback happened | freezes automatic deploys | itay reads the record and removes the freeze |

### 11.6 What itay decides, and what only he can do

Decisions: M or T (11.3, decided: M); the notification topic for deploy messages (its own 0600 file, not the
notifier's); the hours and the cooling-off; release directories (they move the unit's working
directory, a host change); root-owned install through `aos-setup` (recommended) or a plane-user copy.

Only itay, on the box and in GitHub: install `aos-deploy` with copies of `verify-deploy.sh` and
`deploy-classify.mjs` through `aos-setup` (the one root step), enable the user timer, switch the unit to
release directories, and add the `main` ruleset. **No new sudo rule is needed**: git, pnpm, the backup
unit and `systemctl --user` all run as the plane user. Each of these is its own go.

### 11.7 Slices

1. **This change** (CI only): deploy-readiness boots guarded builds again; the `ci` class; this section.
2. **Built (2026-12-23):** `scripts/deploy-gate.mjs` checks gates 2 to 4: the target is on `main` and
   newer, every step is a PR merged by the owner and not from `os/*`, the cooling-off, and the newest
   `check` and `readiness` runs on the exact SHA. It is anonymous and read-only, and it exits 0 approved,
   3 refused, 4 wait, 2 could not decide. It is in the `guard` class, so the installed copy is what runs.
   On a host behind a proxy, Node needs `NODE_USE_ENV_PROXY=1`. The admission checks of gate 10 move to
   slice 3, because `verify-deploy.sh` holds no credential and the phase is read from the database there.
3. **Built (2026-12-23):** `setup/aos-deploy --dry-run` runs gates 1 to 7 on the box and changes nothing.
   Its only write is its own bare cache of `main` under `~/.cache/aos-deploy`, and it never touches the
   live checkout's `.git`. It reads the database with `python3` in `mode=ro`. The workspace phase is
   `state.phase` of the `workspace_admission` snapshot. It censuses the agent slice the way
   `host-admission.ts` does, and calls the installed `deploy-gate.mjs` and `deploy-classify.mjs`.
   Exit codes: 0 would deploy, 3 refused, 4 wait, 2 blocked. Without `--dry-run` it does nothing. To try
   it, itay installs it root-owned with the two scripts (header of the file) and runs it by hand for a
   few merges. Gate 10's admission checks come with the real run in slice 4.
4. **Built (2026-12-23), not installed:** release directories and an owner-run real deploy, section 12.
   Exit as phase 1 (section 7): three `PASS` records and one deliberate rollback drill.
5. **Built (2026-12-23), not installed:** the timer and the unattended mode, section 12. Enabling it is
   itay's go, and that is the moment merges start deploying by themselves.

## 12. What is built: the real run and the timer

`setup/aos-deploy` has four modes. The gates are those of 11.4, and all of them run in every mode.

| Mode | Who | What |
| --- | --- | --- |
| `--dry-run` | anyone on the box | the gates before a change; changes nothing |
| `--adopt` | itay, once | the live checkout moves to `aos-releases/adopted-<stamp>` and a link takes its place; no restart |
| `--run [--target SHA]` | itay | one deploy. His typed `yes` replaces the cooling-off, the hours and the announcement |
| `--from-main` | `aos-deploy.timer` | one deploy, unattended |

### 12.1 One deploy

1. All gates. The running release must also pass `verify-deploy` sections 1, 2 and 4: a rollback is judged
   by the same check, so a plane that fails it already gives no usable answer.
2. Build `aos-releases/<sha>/`, a clone of its own, while the old release keeps serving. A `<sha>.ready`
   file marks a whole build, and a later run reuses it.
3. `config:check` from the new release on the live config. It must also print `config ok:`. A check that
   prints nothing did not run.
4. `aos-backup.service`. Its journal must say `"integrity": "ok"` and `off-host copy done`.
5. The config again, then the idle gates, the freeze file and the checkout. If anything moved, the run waits
   and nothing was touched.
6. Write `deployments/in-progress.json`, move the link with one rename, restart the unit. From here a
   closed SSH session, Ctrl-C or a reader of the output that went away (`| tee log`) does not stop it.
7. Judge: the installed `verify-deploy.sh` (all sections, `STAMP=require`), `GET /api/admission` answers
   401 (a build without admission answers 404), 120 s of soak with no restart and no fatal log line, the
   expected number of migrations, and an unchanged admission state.
8. `PASS`: keep the newest three builds. The live one, the previous one, the adopted checkout and any
   release with worktrees, or with a process that works in it, are never removed.
9. Anything else after step 6: write the freeze file, move the link back, restart, judge the old release
   the same way, and record `ROLLED_BACK` or `ROLLBACK_FAILED`. The database is never restored.

### 12.2 Rules that differ from sections 6 and 11, and why

- **`HEAD` need not be the last `PASS` record** (gate 7). Every manual upgrade would otherwise block
  automatic deploys. The checkout must be clean and on `main`, and it must pass its own check.
- **Error-level log lines do not fail the soak, fatal ones do.** One failed provider probe logs an error,
  and it must not undo a good deploy. The heartbeat check of 6.6 step 6 is not built.
- **itay closing the workspace during a deploy** is recorded and is not a failure. A phase that moves
  without a new admission event is.
- **A target that failed once is not tried again by the timer.** A new merge or `--run` is needed.
- **After a rollback, removing the freeze file is the acknowledgement.** The index line records that the
  run set the file. If it could not, the last record alone refuses.
- **An interrupted deploy is not repaired by itself.** `in-progress.json` makes every later run refuse
  until itay has looked at the plane and removed it.
- **No announcement, no unattended deploy.** The timer mode refuses without a topic file, and a message that
  cannot be sent stops the run. The deploy waits 15 minutes from the announcement of that exact commit.
  A merge made at night is announced at 08:00 and goes live from about 08:20.
- **The announcement starts with the cards.** Every pull request carries one PNG and three Hebrew sentences for itay
  (`scripts/pr-card.mjs`). The message holds the sentences of each pull request in the range, newest first, and the
  newest card's picture by its public URL. A missing or outdated card is said in a line and does not stop the deploy
  of what itay merged: there a card is information, not a gate. A merge without a click needs one (section 13). If the cards cannot be read or that message is refused, the plain one is sent.
- **GitHub is asked only when the answer matters.** Anonymous reads are limited to 60 an hour, and a range
  costs two per merge. Merged pull requests are remembered in `~/.cache/aos-deploy/merged.jsonl`, so a range of
  30 merges or more is read over two or more hours, and `--run` can then decide it too.
- **A refusal is told and recorded once per reason**, not every ten minutes. Six undecided runs in a row
  are told once, a missing tool or helper included. So is a deploy that has waited for a day.
- **Idle means what the plane means.** The script runs the queries of `SOURCES` in `admission-drain.ts` (open
  runs, unsettled attempts, dispatches, handoffs, input, approvals, acceptance runs, mutations), and a test
  keeps the two lists equal. Reopening the workspace already requires that all of them are empty, so an old
  row cannot block from the start. A call without a row is known only inside the plane and is not seen.
- **The timer mode refuses while `main` has no ruleset** with the rules of 11.3.1 item 2. `--run` does not ask.

### 12.3 Set-up, in order. Every step is itay's, on the box, and each is its own go

First, in GitHub, the ruleset of 11.3.1 (Settings, Rules, Rulesets, New branch ruleset), or from any computer
where `gh` is signed in:

```bash
gh api -X POST repos/osovlanski/ai-control-plan/rulesets --input - <<'JSON'
{ "name": "main", "target": "branch", "enforcement": "active",
  "conditions": { "ref_name": { "include": ["~DEFAULT_BRANCH"], "exclude": [] } },
  "rules": [
    { "type": "deletion" }, { "type": "non_fast_forward" },
    { "type": "pull_request", "parameters": { "required_approving_review_count": 0, "dismiss_stale_reviews_on_push": false,
      "require_code_owner_review": false, "require_last_push_approval": false, "required_review_thread_resolution": false } },
    { "type": "required_status_checks", "parameters": { "strict_required_status_checks_policy": false,
      "required_status_checks": [ { "context": "check" } ] } } ] }
JSON
```

The manual upgrade that brings this file to the box comes next. From the upgraded checkout:

```bash
cd ~/workspace/personal/ai-control-plan-operator
sudo install -o root -g root -m 0755 setup/aos-deploy /usr/local/lib/aos/aos-deploy
sudo install -o root -g root -m 0644 scripts/{deploy-gate,deploy-classify,pr-card,merge-lane}.mjs scripts/verify-deploy.sh /usr/local/lib/aos/
/usr/local/lib/aos/aos-deploy --dry-run     # exit 0 or 4
/usr/local/lib/aos/aos-deploy --adopt       # no restart
/usr/local/lib/aos/aos-deploy --run         # after the next ordinary merge; three times, on different merges
```

`--adopt` lists the files that git does not track in the checkout. A new release will not have them, so
read that list first. Sessions that were started inside the checkout keep working in the adopted
directory and need a restart to see a newer release.

The rollback drill is a merge that cannot start, on a day without a window. Then the timer:

```bash
install -m 0600 /dev/null ~/.config/aos/deploy-ntfy-topic && nano ~/.config/aos/deploy-ntfy-topic   # one long random topic name, its own
sudo install -o root -g root -m 0644 setup/aos-deploy.service setup/aos-deploy.timer /etc/systemd/user/
systemctl --user daemon-reload
systemctl --user start aos-deploy.service; journalctl --user -u aos-deploy.service -n 60 -o cat   # one run by hand
systemctl --user enable --now aos-deploy.timer
```

The run by hand matters: a user unit has a shorter `PATH` than a login shell, so `--run` can work where the
timer would not. Its last lines must be `UP TO DATE`, `WAIT` or a refusal you expect, and not `BLOCKED`.

- **Stop:** `touch ~/.config/aos/deploy-freeze`, or `systemctl --user disable --now aos-deploy.timer`.
- **Read:** `journalctl --user -u aos-deploy.service`, and `~/.agent-plane/personal/deployments/`.
- **Undo the adoption:** put the link back on the adopted directory and restart; or stop the plane, remove
  the link, move the directory back and run `git worktree repair` in it.
- **Manual upgrades** work as before. `$OP` is then the live release directory, and its name no longer says
  which commit it holds. `git -C $OP rev-parse HEAD` does.

### 12.4 Migrations that only add tables (2026-12-25)

itay approved on 2026-12-25 that these install by themselves, with a backup before and an automatic rollback.
The deploy tool itself, `setup/`, CI and dependencies stay manual. He also decided that a change to permissions or
approvals installs by itself once he merged it, with or without such a migration. Merging either is his click (13.1).

**Which.** `deploy-classify.mjs` reads the SQL of each migration in the range. It accepts `CREATE TABLE`, and indexes
and triggers on a table that the same range creates. A trigger may only read or `RAISE`. Everything else, and anything
it cannot read, is class `migration` as before: `ALTER`, `DROP`, rows, `PRAGMA`, `IF NOT EXISTS`, quoted names, an
edited or removed migration, a number below one that already ran. One such migration makes the whole range manual.
A new table may point only at a table in `KEPT_TABLES`, whose rows the plane never deletes (a test checks that
against the code). Otherwise its rows could stop the previous release from deleting one after a rollback.

**No workspace secret is needed.** The plane applies its migrations when it opens the database at boot, each in one
transaction, and the restart is the same as for any deploy. The workspace stays `open`; the idle gates apply as before.

**Before the switch**, right after the backup of step 4, the new release opens a *copy* of that backup with its own
code. The deploy goes on only when the copy gained exactly the new tables, they are empty, and every existing table has the
same definition and the same rows. A failure here is `FAIL`, and the running plane was not touched.

**A rollback goes back to the previous release and does not restore the database.** That release does not know the new
table, so the table stays, unused, and no work done since the backup is lost. The backup is there for a person, with
`restore-runbook.md`. The fix can carry the same migration: it is in the database already and does not run again. If
the fix *edited* it, also by taking something out, the copy shows the difference and the deploy fails before the switch: use a new migration.

**What remains.** The check of the copy reads every row twice, so it grows with the database. New code that writes new
values into an old table is a risk of every deploy, and this check does not see it.

## 13. Two merge lanes (2026-12-24)

itay decided on 2026-12-24 that an ordinary change merges and installs by itself, and that the sensitive kinds wait
for his click. This replaces D-10's "auto-merge off".

### 13.1 Which lane

`scripts/merge-lane.mjs` answers from git alone. Any one of these makes it **click**:

| Reason | What the script looks at |
| --- | --- |
| database | `apps/api/src/db/**` |
| dependencies | the `deps` class of 6.3 |
| server settings | `setup/**`, `apps/api/src/config.ts`, `.env*` |
| deploy tools | every script: `scripts/**`, `apps/*/scripts/**`, `*.sh` |
| CI | `.github/**`, `*.config.*`, `tsconfig*`, the code of `eval/`, and any file in the root except the README and the plans, because tools find their files there by name |
| sign-in, permissions, approvals, admission | all server code, whole, except four modules (below); and in those every added or removed **line** that speaks of one of them. In the web: every file that takes part in sign-in, or shows or sends an approval, whole. It is found by what it contains, before or after the change |
| tests | a test that is removed or switched off, and any edit of a test of the four areas or of the deploy, except the API version it names |
| (D-10) agent instructions | `AGENTS.md`, `CLAUDE.md`, `.claude/**` and the like, `docs/PROJECT_MEMORY.md` |
| (11.3) the Autopilot | an `os/*` branch, and `docs/progress/backlog.yaml`, which it runs |
| (6.3) a major API version | the `contract-major` class |

**What is not known to be harmless waits.** Only the web's `src/` and its pictures, the docs, the plans, the tests and the four server modules of
`PLAIN_SERVER` in the script may be ordinary; the rows above still take their part out of those. The four read and
advise, and no dispatch, budget, sign-in or approval depends on them. Three reviews showed why it is this way round. Words are not
enough: `if (repoPath && !repoAllowed(repoPath))` can become `if (false)` without any word of the four areas. A list of
the files that hold guards is not enough either: it missed six. Now a forgotten file costs a click and opens nothing.
The catalog with the prices waits as well, because budgets are counted with them. The web has the same trap: in the
function that sends the answer, `approved` can become `approved: true`.

The rules err toward a click. Judged so, 7 of the 85 merges from 2026-12-10 to 2026-12-24 would have been ordinary
(cards left out, there were none): docs, tests and a web page. Six more touched `api.ts`, the mission page or another
file that also handles approvals. Moving that part of them to small files of its own would win such changes back.

A click is about the merge only. What itay merged installs by itself exactly as before when its class is `auto`: a
change to sign-in does, and so does a migration that only adds tables (12.4). Any other migration does not.

### 13.2 The ordinary lane

`.github/workflows/merge-lane.yml` runs `scripts/merge-lane-run.mjs` when CI or deploy-readiness ends, and every 15
minutes. It merges the oldest open pull request that is not a draft, is into `main`, is opened by `osovlanski` from a
branch of this repository, has a green `check` from GitHub Actions on its head commit, has a card that fits, and is
ordinary. The `check` must come from a run for this pull request into `main`: a stacked one that was retargeted needs a
new commit, so that CI runs again. A branch that ever had a pull request into another base does not qualify. Then it stops until `main` is green again.

- **One at a time.** `check` and `readiness` must be green on `main`'s head first. Each merge is tested on its own,
  two changes that only break together stop at the first red `main`, and a red `main` stops the lane. The
  fix then needs a click.
- **Bound to the commit.** The merge names the head SHA that was judged, and GitHub refuses it if the branch moved.
- **No pull request code runs with write access.** The workflow runs from `main`, with `main`'s scripts, and reads a pull
  request's commits as data. It uses the token of its own run: no secret is stored, and no repository setting changes.
- **It starts the checks on `main` itself.** GitHub starts no push workflow for a merge made with that token, so the
  script starts CI and deploy-readiness by `workflow_dispatch`. If that fails, a later run finds a `main` without checks
  and starts them.
- **The schedule is only a safety net.** GitHub starts it late or skips it: one run in the first six hours. A pull
  request that leaves draft after its CI ended may wait for hours. Actions, merge-lane, "Run workflow" looks at once.
- **To hold one pull request:** make it a draft. **To stop the lane:** GitHub, Actions, merge-lane, "Disable workflow".
  To stop the installs too: the freeze file (12.3).

### 13.3 The box judges again

Such a merge shows `merged_by: github-actions[bot]`, so it can be told from itay's. `deploy-gate.mjs` accepts that name
only when the installed `merge-lane.mjs`, run on what the merge commit really changed on `main`, also says ordinary with
a fitting card. Otherwise it refuses and tells him, as for any refusal. So a workflow that was tampered with on GitHub
still cannot install a sensitive change without his click. What it can do is what 11.3.1 already accepts.

`deploy-gate.mjs` now needs `merge-lane.mjs`, `deploy-classify.mjs` and `pr-card.mjs` beside it, so the box needs the
install command of 12.3 again. Until then the installed copy refuses every merge that itay did not make.

### 13.4 What remains

- **A risky change in plain words.** The script knows places and words, not meaning. An ordinary module that uses a guard wrongly in new words passes it. The tests, the cooling-off with the
  card, the health check and the rollback are what is left for that. The author must keep such a change in draft.
- **Anyone who can push a branch here can open an ordinary pull request.** That is itay, his agents and the D-3 token.
  11.3.1 accepts that for merges already; the lane adds no new holder of that power.

## Verdict

Section 12 was driven on a throwaway systemd host with the real plane (see its pull request); it has not run
on the box. Revision 2026-12-23: the readiness fix in the same change was driven (see its pull request). The design itself is
**SKIP**. Original: **SKIP.** Docs only: no runtime surface was changed or driven. No box was read; the box facts used
are either quoted from repo docs or marked unverified.
