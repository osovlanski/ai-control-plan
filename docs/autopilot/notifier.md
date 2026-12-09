# aos-notifier: "needs you" messages

PR #381 shipped `apps/notifier` and `setup/systemd/aos-notifier.service`. The OCI
reference host had no notifier unit at the December 9 readiness check.

The plane has no push channel of its own. `aos inbox`, the Web Overview and the MCP `list_tasks`
only answer when you ask. The notifier is a small sidecar that asks for you and sends a message
to your phone (ntfy) or mailbox (SMTP) when something is waiting.

## What it sends

| Event | When | Once per |
|---|---|---|
| Task needs you | `GET /api/tasks` shows `stage.value = needs-you` (rules `awaiting-approval`, `waiting-input`, `limit-paused`) | task and rule. When the task leaves `needs-you` the record is dropped, so a later return is sent again |
| Morning report | `GET /api/autopilot/report` shows the latest window with `closed: true` | Autopilot window |

A message holds only the task ID, the stage rule, and for a report the window ID, attempt and
outcome counts, the unresolved-effect count and the Autopilot status. Tasks have no title field,
so the task's goal, prompt, output, approval payloads, effect details and any other plane text are
never read into a message or the log. With `webBaseUrl` set, a message also carries
`<webBaseUrl>/#/missions/<taskId>` (the same link the MCP connector uses).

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
  before the next plane read. A normal restart with that record on disk suppresses the repeat.
  A crash after a sink accepts a message and before its record reaches disk can cause a repeat.
  A failed state write is retried before the next poll. Each record names the sinks that took the message: a sink that
  failed is retried alone, and one that worked is never repeated. If every sink fails, nothing is
  recorded and the next poll tries again. A state file that does not parse is moved aside to
  `state.json.corrupt-<time>` and the notifier starts empty (a still-waiting task is announced once
  more).
- **SMTP over TLS only.** `tls` validates the server certificate against the system CAs.
  `starttls` refuses a server that does not offer it, refuses the upgrade if the server sent
  anything after its `220` in plaintext, and trusts only replies read over the TLS session.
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

2. Write the config as `/etc/aos-notifier/notifier.json` (root, 0600, in a 0700 directory) and
   copy the credential next to it. The notifier refuses a config or credential file that group or
   others can read.

   ```json
   {
     "plane": { "url": "http://127.0.0.1:<plane port>", "credentialFile": "$CREDENTIALS_DIRECTORY/plane-credential.json" },
     "pollSeconds": 30,
     "stateFile": "/var/lib/aos-notifier/state.json",
     "notify": { "needsYou": true, "morningReport": true },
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
   - Omit `webBaseUrl` until the owner approves an origin and the Web thread confirms the
     `/#/missions/<taskId>` route for an authenticated recipient.
   - Paths may start with `~/` (home) or `$CREDENTIALS_DIRECTORY/` (the unit's credential copies).

3. Build, install and start (needs sudo; `node` must be on the system PATH, not only under a
   home directory such as nvm, because `ProtectHome` hides it):

   ```
   pnpm --filter @agent-plane/notifier build
   sudo install -d -m 0755 /opt/aos-notifier && sudo cp -r apps/notifier/dist/. /opt/aos-notifier/
   sudo install -d -m 0700 /etc/aos-notifier
   sudo install -m 0600 notifier.json /etc/aos-notifier/notifier.json
   sudo install -m 0600 ~/.agent-plane/personal/api-credential.notifier.json /etc/aos-notifier/
   sudo install -m 0644 setup/systemd/aos-notifier.service /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl start aos-notifier
   ```

   Before starting the unit in step 3, use the approved sink and a 0600 copy of the config for
   `node apps/notifier/dist/main.js --config <copy> --test`. This sends one test message to
   each configured sink without polling the Plane. Confirm receipt with the owner.

`--once` polls one time and exits 0 when every send worked and the state was written.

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
   with `sudo systemctl enable aos-notifier`.

```sh
systemctl show aos-notifier -p ActiveState,SubState,DynamicUser,MainPID,NRestarts \
  -p CPUUsageNSec,MemoryCurrent,MemoryPeak,TasksCurrent
journalctl -u aos-notifier --since '<activation time>' --no-pager
```

## Rollback and revocation

1. Stop and disable the notifier with `sudo systemctl disable --now aos-notifier`. Check that it
   is inactive and preserve its protected state file for a later normal restart. Clear the state
   only if the owner accepts repeating the notices for tasks still waiting.
2. Revoke the notifier's named Plane credential and any notifier-specific sink credential.
   Rotation with a grace period leaves the old Plane credential valid until expiry. For
   immediate revocation, move `api-credential.notifier.json` out of the Plane credential
   directory and confirm revocation with a protected read request from the old copy until the
   Plane refuses it. Remove the deployed service copy after verification. Leave other Plane
   credentials in place.
3. If restoring a previous build, restore the matching root-owned files and unit, reload
   systemd and repeat the startup and protected credential checks before re-enabling. If
   uninstalling, remove the reviewed unit and its configuration from service locations and
   run `sudo systemctl daemon-reload`.

## Not covered

- It does not notify when the plane is down: the external heartbeat (P0-7a) owns that.
- Unresolved session-input deliveries (`aos inbox` second list) are not announced.
- No digest or quiet hours: every new needs-you task is its own message. A task that flaps in and
  out of `limit-paused` (a usage limit re-pausing it after each cooldown) is announced on every
  re-entry; a per-task cooldown is a possible follow-up.
- The morning report fires when the latest window's `closes_at` passes, even if attempts are still
  settling. If the notifier is down until the next window opens, that night's report is not sent.
