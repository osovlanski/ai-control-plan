# aos-notifier: "needs you" messages

Status: PR #381 shipped `apps/notifier` and `setup/systemd/aos-notifier.service`. The OCI
reference host had no notifier unit at the December 9 readiness check. An install and rollback
script, `apps/notifier/scripts/install.sh`, has been driven in a disposable systemd 255 container
with a fake plane and fake ntfy/SMTP sinks (see "Verification"). **Installed on the OCI host on
2026-12-09** by the owner, with the ntfy sink, and enabled at boot (see "Live"). The delivery
channel, the `notifier` credential and any reinstall remain owner decisions. The unit is a system unit with its own transient user.

The plane has no push channel of its own. `aos inbox`, the Web Overview and the MCP `list_tasks`
only answer when you ask. The notifier is a small sidecar that asks for you and sends a message
to your phone (ntfy) or mailbox (SMTP) when something is waiting.

## What it sends

| Event | When | Once per |
|---|---|---|
| Task needs you | `GET /api/tasks` shows `stage.value = needs-you` (rules `awaiting-approval`, `waiting-input`, `limit-paused`) | task and rule. When the task leaves `needs-you` the record is dropped, so a later return is sent again. A `limit-paused` return inside the cooldown (below) is held |
| A finished mission's pull request needs you | `GET /api/tasks` row carries `follow` (API 2.86): `pull-request-ready` when all its checks passed, `pull-request` for any other reason | task and one sentence. Dropped and sent again like the row above |
| Morning report | `GET /api/autopilot/report` shows the latest window with `closed: true` | Autopilot window |

A message holds only the task ID, the stage rule, and for a report the window ID, attempt and
outcome counts, the unresolved-effect count and the Autopilot status. Tasks have no title field,
so the task's goal, prompt, output, approval payloads, effect details and any other plane text are
never read into a message or the log. With `webBaseUrl` set, a message also carries
`<webBaseUrl>/#/missions/<taskId>` (the same link the MCP connector uses). An `awaiting-approval`
message carries `<webBaseUrl>/#/missions/<taskId>/approval` instead: the mission page opens scrolled
to the approval waiting now, with focus on its card (not on Approve or Deny). The link names no
approval, because `GET /api/tasks` under `tasks.read` does not return approval IDs and the
credential is not widened for it; the page reads the pending approval from the plane as on any visit,
and when none is waiting any more it is the plain mission page. The message text is unchanged (task ID
and rule only: no tool name, command, path or goal, since ntfy is a third-party server), it carries no
action button, and the approval is answered only in the signed-in Web session.

A task that a usage limit pauses again after each cooldown would otherwise be announced on every
re-entry to `limit-paused`. The notifier keeps `limitPausedAt` (task ID to the time its last
`limit-paused` message went out) in its state file, outside the per-task record that is dropped when
the task leaves `needs-you`. A return to `limit-paused` within `limitPausedCooldownMinutes` of that time
is held: it is recorded for every sink, so it is not sent later while the task stays paused, and the
journal logs `held task:<id> (limit-paused)`. The window starts at the last message that went out, not
at the last held return. Another rule (`awaiting-approval`, `waiting-input`) is never held. The
default is 60 minutes; `0` turns it off.

`awaiting-approval` messages and reports with unresolved effects are sent at high priority.

## Boundaries

- **Read-only.** It calls two `GET` routes under `tasks.read` and nothing else. It refuses to start
  with a secret that holds any grant that is not `*.read` (for example `commands.write` or
  `events.stream`), so it cannot approve, start or cancel anything. A secret rotated to a write
  grant while it runs fails the next poll with that reason.
- **Its own user.** The unit is a system unit with `DynamicUser=yes`: the notifier is not the plane
  user. `ProtectHome=yes` hides every home directory, so the plane's full-power
  `api-credential.json`, its database and the checkout are out of reach even if the process is
  compromised; the filesystem is read-only except its state directory, with no capabilities and
  `NoNewPrivileges` (`systemd-analyze security` exposure 1.3). It runs compiled JS from a
  root-owned `/opt/aos-notifier`, not code from a writable checkout.
- **Its own credential file.** It reads only `api-credential.notifier.json` (a separate named
  credential), copied to `/etc/aos-notifier/` and handed over with `LoadCredential=`, so only this
  service sees the copy.
- **Loopback only.** `plane.url` must be the plane's loopback origin. It never opens the plane
  database.
- **Its own state.** De-duplication lives in its own JSON file (`/var/lib/aos-notifier/state.json`,
  0600 in a 0700 directory), never in the plane database. The file is written after every send,
  before the next plane read, so a normal restart does not repeat a message that went out; a
  failed write is retried before the next poll. A crash can still repeat one (see "Delivery
  guarantee"). Each record names the sinks that took the message: a sink that
  failed is retried alone, and one that worked is never repeated. If every sink fails, nothing is
  recorded and the next poll tries again. A state file that does not parse is moved aside to
  `state.json.corrupt-<time>` and the notifier starts empty (a still-waiting task is announced once
  more).
- **SMTP over TLS only.** `tls` validates the server certificate against the system CAs.
  `starttls` refuses a server that does not offer it, refuses the upgrade if the server sent
  anything after its `220` in plaintext, and trusts only replies read over the TLS session. A
  username and password are refused with `security: none`, so `AUTH` is never sent in plaintext,
  even to a loopback relay.
- **No secrets in logs.** Logs (the journal) carry keys such as `task:<id>`, the rule and the sink
  name. The ntfy topic URL is itself a secret for an open topic, so errors name the sink, never the
  URL. SMTP errors never quote the `AUTH` line. A config file that is not valid JSON is reported
  without the parser's detail, which would quote the file's text.

## Setup (operator)

These are owner steps. Before minting the credential or starting the unit, agree on the reviewed
revision, the approved ntfy topic or SMTP recipient, the test notification, and the rollback
operator. Stage the build and verify the unit in a disposable systemd environment with fake
credentials and loopback sinks first.

1. Mint a read-only credential for it. This writes `api-credential.notifier.json` beside the
   plane's own credential and does not touch any other:

   ```
   pnpm --filter @agent-plane/api rotate --name notifier --capabilities tasks.read
   ```

2. Write the config as a `0600` file anywhere you like (`notifier.json` below); step 3 copies it,
   with the credential, to `/etc/aos-notifier/` (root, `0600` files in a `0700` directory). The
   unit refuses a source that group or others can read. Pick the sinks you decided on: one is
   enough, and the ntfy and SMTP entries below are both examples.

   ```json
   {
     "plane": { "url": "http://127.0.0.1:<plane port>", "credentialFile": "$CREDENTIALS_DIRECTORY/plane-credential.json" },
     "pollSeconds": 30,
     "stateFile": "/var/lib/aos-notifier/state.json",
     "notify": { "needsYou": true, "morningReport": true },
     "limitPausedCooldownMinutes": 60,
     "sinks": [
       { "kind": "ntfy", "name": "phone", "topicUrl": "https://ntfy.sh/<long random topic>" },
       { "kind": "smtp", "name": "mail", "host": "<smtp host>", "port": 465, "security": "tls",
         "username": "<user>", "password": "<app password>", "from": "<from address>", "to": ["<your address>"] }
     ]
   }
   ```

   - `ntfy`: `topicUrl` must be `https://<server>/<topic>` (plain `http` only to a loopback host).
     Anyone who knows an open topic's name can read it, so use a long random topic, or a protected
     topic with `"token": "<access token>"`.
   - `smtp`: `security` is `tls` (implicit, usually 465) or `starttls` (usually 587). `none` is
     allowed only to a loopback host. Authentication is `AUTH PLAIN`, only over TLS.
   - `pollSeconds` is 5 to 3600 (default 30). `notify` switches default to `true`.
   - `limitPausedCooldownMinutes` is 0 to 10080 (default 60; 0 turns the cooldown off).
   - Omit `webBaseUrl` until the owner approves an origin. It serves `/#/missions/<taskId>` and
     `/#/missions/<taskId>/approval` for an authenticated recipient.
   - Paths may start with `~/` (home) or `$CREDENTIALS_DIRECTORY/` (the unit's credential copies).

3. Build, then install with the script. It prints its plan and changes nothing without
   `--apply`; with `--apply` it needs root:

   ```
   pnpm --filter @agent-plane/notifier build
   apps/notifier/scripts/install.sh install --config notifier.json \
     --credential ~/.agent-plane/personal/api-credential.notifier.json            # plan only
   sudo apps/notifier/scripts/install.sh install --config notifier.json \
     --credential ~/.agent-plane/personal/api-credential.notifier.json --apply
   journalctl -u aos-notifier -f
   ```

   What `--apply` does, in order:
   - Prints the step 1 mint as an owner step. It never mints or revokes a credential.
   - Preflight: `node` 22 or later on the system PATH (`/usr/local/bin` or `/usr/bin`; a node under
     a home directory, such as nvm, is hidden by `ProtectHome`), systemd 250 or later, a built
     `dist/`, and regular files for `--config` and `--credential`.
   - Copies both to `/etc/aos-notifier/` (root, `0700`) as root `0600` files, then runs
     `main.js --check-sources` on the copies (below). Stops if it fails.
   - Puts the compiled code in root-owned `/opt/aos-notifier` (the previous copy is kept as
     `/opt/aos-notifier.prev` until the next install).
   - Installs the unit, runs `systemd-analyze verify`, `daemon-reload` and `restart`, waits for
     `aos-notifier started` and fails if the unit is not active. It does not enable the unit at
     boot unless you add `--enable`: do that after the activation evidence below passes and the
     owner approves persistence on boot.

4. Before step 3, check the sinks without reading the plane: `--test` sends one test message
   through every sink and reads nothing else. Run it as yourself against a 0600 copy of the config:
   `node apps/notifier/dist/main.js --config <copy> --test`.

`--once` polls one time and exits 0 when every send worked and the state was written.

### Source check on every start

systemd copies a `LoadCredential=` file into the unit's private credential directory as
root:root `0440` with an ACL for the service user, whatever the source's mode, so the notifier
cannot tell a group-readable source from a private one. The unit therefore runs, as root and
before every start (`ExecStartPre=+`):

```
node /opt/aos-notifier/main.js --check-sources --config /etc/aos-notifier/notifier.json \
  --credential /etc/aos-notifier/api-credential.notifier.json
```

It refuses (exit 2, the unit stays failed and is not restarted) a source that is not a regular
root-owned file with no group or other bits, a directory with group or other bits, a config that
does not parse, and a credential without `tasks.read` or with any grant that is not `*.read`. Fix
the file and run `sudo systemctl reset-failed aos-notifier && sudo systemctl start aos-notifier`.
Inside the sandbox the notifier accepts only those systemd copies: read-only, no other bits, group
bits only with the root group, inside `$CREDENTIALS_DIRECTORY`. Anywhere else it still requires
`0600`.

The unit restarts only after a signal or crash (`Restart=on-abnormal`). A plane or sink outage
never stops the process: the poll loop logs it and retries.

## Activation evidence

Run the protocol with temporary state and separate loopback sinks in the disposable environment
first. On the reference host, use an owner-approved harmless needs-you task and the approved sink.
Confirm the poll stays read-only and receives the expected task and report. Record delivery time
and task ID with the owner's receipt, and check the body and journal for sensitive task or
approval data. Keep destination URLs, credentials and screenshots with private operator evidence.

1. Confirm the system unit runs as a distinct transient user with the credential files supplied
   by systemd and state owned by that user. Check a harmless fixture outside its allowed
   filesystem and confirm it cannot be read. Check an HTTP poll with the named `tasks.read`
   credential and verify the credential's grant set via Plane metadata.
2. Wait for a successful delivery and persisted state, restart the unit while the task still
   needs attention, and observe at least two polls. Confirm the sink receives no duplicate.
   In the two-sink fixture, refuse the first send at one sink and recover it on a later poll.
   Verify the healthy sink sees one message and the recovering sink sees one successful
   delivery. Keep the external recipient ambiguity after a crash in the handover.
3. Record at least ten idle polls and one delivery cycle. Capture elapsed time, poll interval,
   CPU time delta, memory and task count. Capture restart count and failed deliveries, and
   surface unavailable accounting fields as such.
4. When the verification passes and the owner approves persistence on boot, enable the unit
   with `sudo systemctl enable aos-notifier` (or re-run the install with `--enable`).

```sh
systemctl show aos-notifier -p ActiveState,SubState,DynamicUser,MainPID,NRestarts \
  -p CPUUsageNSec,MemoryCurrent,MemoryPeak,TasksCurrent
journalctl -u aos-notifier --since '<activation time>' --no-pager
```

## Rollback and revocation

```
apps/notifier/scripts/install.sh rollback                 # plan only
sudo apps/notifier/scripts/install.sh rollback --apply    # add --purge-state to drop the de-dup record
```

It disables and stops the unit, removes the unit file, `/etc/aos-notifier` (the config with the
sink secrets and the credential copy) and `/opt/aos-notifier`. The de-duplication state in
`/var/lib/private/aos-notifier` is kept unless `--purge-state`, so a re-install does not repeat
messages already sent.

Revoking the credential is an owner step on the plane user's side, printed by the script and not
run: move `api-credential.notifier.json` out of the plane's credential directory. Rotation with a
grace period leaves the old secret valid until it expires, so moving the file is the immediate
revocation. The running plane notices the change on its next request (it watches the credential
directory), so no plane restart is needed; confirm with one read using the old copy until the
plane refuses it. Leave other plane credentials in place. Retire the sink side too if the channel is dropped: delete the ntfy topic or
token, or the SMTP app password.

To go back to the previous build instead of uninstalling, the last install kept it as
`/opt/aos-notifier.prev`: move it back, restore the matching unit, `daemon-reload`, and repeat
the startup and source checks before re-enabling.

To rotate instead of revoke: run the step 1 command again (the old secret keeps working for the
plane's rotation grace), copy the new file to `/etc/aos-notifier/` with `install -m 0600`, and
`sudo systemctl restart aos-notifier`.

## Delivery guarantee

At least once per sink, not exactly once. A message goes out, then its record is written. A crash
or kill between the two (a window of a few milliseconds), or a state write that keeps failing
until the process stops, repeats that message after the restart. A state file that does not parse
is moved aside and the notifier starts empty, which repeats one message for every task still
waiting. Neither ntfy nor SMTP gives the notifier an idempotency key it could use to close this
window, so exactly-once delivery is not claimed. The other direction is covered: a message is
recorded only after a sink accepted it, so nothing is dropped as "sent" when it was not.

## Verification

Isolated (2026-12-09): an Ubuntu 24.04 container booted with systemd 255 as PID 1, no
nss-systemd, a fake plane on loopback (goal, approval payload, output and effect text all
`FAKE-*-not-real`), a fake ntfy and a fake SMTP server. Installed with `install.sh --apply`, then:
the process ran as a transient UID with no capabilities, `NoNewPrivileges` and a seccomp filter,
could not read `/home` or `/etc/aos-notifier` nor write `/opt` or `/etc`
(`systemd-analyze security` 1.3); each sink got each message once; a restart repeated nothing;
with ntfy failing, SMTP took the new message once and ntfy alone was retried until it worked;
group- or other-readable config, credential or directory, and a credential with `commands.write`,
were each refused with the unit left failed and not restarted; a `SIGKILL` was restarted; the
journal and every delivered message held no `FAKE-*-not-real` marker; `install.sh rollback --apply`
removed the unit, `/etc/aos-notifier` and `/opt/aos-notifier`, kept the state so a re-install sent
nothing again, and `--purge-state` removed it. Over 40 minutes at a 5 s poll (6x the default rate,
958 plane reads, no new messages) the process used 2.1 s of CPU (0.09% of one core); RSS rose from
about 66 MB and levelled off near 81 MB after 25 minutes. A 100,000-poll run of the poll path with
the V8 heap capped at 16 MB neither ran out of memory nor grew (live heap about 9 MB), so the early
climb is deferred garbage collection, not a leak. Raw captures are outside the repo, in the
project's `notifier-activation/` evidence folder.

Live, 2026-12-09 (owner-run on the box, output pasted in the project thread; no Claude host access):
installed on the OCI host with the ntfy sink. `systemctl restart aos-notifier` followed by a 40 s wait
logged 0 new sends (restart deduplication held), and `systemctl enable aos-notifier` linked it into
`multi-user.target`. Stale `waiting-input` tasks were then cleared by the owner.

Live, 2026-12-10 (owner-run, output pasted in the project thread): no restart since 2026-12-09 21:27Z. At 02:30Z the notifier sent one `needs you` message for each of 17 new `waiting-input` tasks, and at 03:00Z one `morning report ready` for window `apw_06527433`, each once (journal, and the ntfy server's own message list agreed: no duplicates). The owner's phone received them after subscribing to the topic in the ntfy app. The tasks came from 17 duplicate `nightly retro` schedules, since disabled; every one of them parked, so a burst like that sends one push per task. The installed build predates the `--test` change (it failed with `$CREDENTIALS_DIRECTORY is not set`); `CREDENTIALS_DIRECTORY=/nonexistent` works around it until the next install. Not observed: per-sink retry against a real outage.

## Not covered

- It does not notify when the plane is down: the external heartbeat (P0-7a) owns that.
- Unresolved session-input deliveries (`aos inbox` second list) are not announced.
- No digest or quiet hours: every new needs-you task is its own message. Only a task that flaps in
  and out of `limit-paused` is rate limited, by the per-task cooldown above; any other rule is
  announced on every re-entry.
- The morning report fires when the latest window's `closes_at` passes, even if attempts are still
  settling. If the notifier is down until the next window opens, that night's report is not sent.
