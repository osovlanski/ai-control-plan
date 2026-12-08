# aos-notifier: "needs you" messages

Status: SHIPPED code, not yet installed on any host. Package: `apps/notifier`. Unit:
`setup/systemd/aos-notifier.service`.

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
  `events.stream`), so it cannot approve, start or cancel anything.
- **Loopback only.** `plane.url` must be the plane's loopback origin. It never opens the plane
  database.
- **Its own state.** De-duplication lives in its own JSON file (`stateFile`, 0600 in a 0700
  directory), never in the plane database. Each record names the sinks that took the message: a
  sink that failed is retried alone on the next poll, and one that worked is never repeated. If
  every sink fails, nothing is recorded and the next poll tries again.
- **No secrets in logs.** Logs (stdout, the journal under systemd) carry keys such as `task:<id>`,
  the rule and the sink name. The ntfy topic URL is itself a secret for an open topic, so errors
  name the sink, never the URL. SMTP errors never quote the `AUTH` line.

## Setup (operator)

1. Mint a read-only credential for it. This writes `api-credential.notifier.json` beside the
   plane's own credential and does not touch any other:

   ```
   pnpm --filter @agent-plane/api rotate --name notifier --capabilities tasks.read
   ```

2. Write `~/.config/aos/notifier.json` and `chmod 600` it. The notifier refuses a config or
   credential file that group or others can read.

   ```json
   {
     "plane": { "url": "http://127.0.0.1:<plane port>", "credentialFile": "~/.agent-plane/personal/api-credential.notifier.json" },
     "pollSeconds": 30,
     "stateFile": "~/.local/state/aos-notifier/state.json",
     "webBaseUrl": "https://<your private Web origin>",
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
   - `webBaseUrl` is optional. Leave it out if a link should not travel through the sink.

3. Check the sinks without reading the plane:

   ```
   cd apps/notifier && node --import tsx src/main.ts --test
   ```

4. Install and start the user unit:

   ```
   install -D -m 0644 setup/systemd/aos-notifier.service ~/.config/systemd/user/aos-notifier.service
   systemctl --user daemon-reload && systemctl --user enable --now aos-notifier
   journalctl --user -u aos-notifier -f
   ```

   `~/.config/aos/notifier.env` may set `AOS_REPO_DIR` (default `~/ai-control-plan`) and
   `AOS_NOTIFIER_CONFIG`. On a host where the plane user is not logged in, the unit needs
   `loginctl enable-linger` for that user, as the other user units do.

`--once` polls one time and exits 0 when every send worked, so it can also run from a timer.

## Revoking

Rotate the named credential to a short grace, or delete `api-credential.notifier.json`; the
notifier re-reads the secret every poll and stops being able to read at once. Stop the unit with
`systemctl --user disable --now aos-notifier`.

## Not covered

- It does not notify when the plane is down: the external heartbeat (P0-7a) owns that.
- Unresolved session-input deliveries (`aos inbox` second list) are not announced.
- No digest or quiet hours: every new needs-you task is its own message.
