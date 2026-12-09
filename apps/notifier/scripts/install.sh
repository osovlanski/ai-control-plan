#!/usr/bin/env bash
# aos-notifier install and rollback (docs/autopilot/notifier.md "Setup" and "Rollback").
#
#   install.sh install  --config <notifier.json> --credential <api-credential.notifier.json> [--repo <checkout>] [--enable] [--apply]
#   install.sh rollback [--purge-state] [--apply]
#
# Without --apply it prints the plan and changes nothing. install starts the unit but enables it at
# boot only with --enable (after the activation evidence passes and the owner approves). With --apply it must run as root (sudo).
# It never mints or revokes the plane credential: those are owner steps on the plane user's side,
# printed here and not run. It never reads the plane database or the plane's own credential.
set -euo pipefail

UNIT=aos-notifier
UNIT_PATH=/etc/systemd/system/aos-notifier.service
ETC_DIR=/etc/aos-notifier
OPT_DIR=/opt/aos-notifier
# DynamicUser= keeps StateDirectory= under /var/lib/private and links /var/lib/aos-notifier to it.
STATE_DIRS=(/var/lib/private/aos-notifier /var/lib/aos-notifier)

usage() { sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }
die() { echo "install.sh: $*" >&2; exit 1; }

[ $# -ge 1 ] || usage
ACTION=$1; shift
APPLY=0; CONFIG=; CREDENTIAL=; PURGE_STATE=0; ENABLE=0
REPO=$(cd "$(dirname "$0")/../../.." && pwd)
while [ $# -gt 0 ]; do
  case $1 in
    --apply) APPLY=1 ;;
    --config) CONFIG=${2:?}; shift ;;
    --credential) CREDENTIAL=${2:?}; shift ;;
    --repo) REPO=${2:?}; shift ;;
    --purge-state) PURGE_STATE=1 ;;
    --enable) ENABLE=1 ;;
    -h|--help) usage ;;
    *) die "unknown argument $1" ;;
  esac
  shift
done

# Prints a step; runs it only with --apply.
run() { echo "+ $*"; if [ "$APPLY" = 1 ]; then "$@"; fi; }
owner_step() { echo "OWNER STEP (not run by this script): $*"; }

if [ "$APPLY" = 1 ] && [ "$(id -u)" != 0 ]; then die "--apply needs root (sudo)"; fi
[ "$APPLY" = 1 ] || echo "# Plan only. Nothing is changed. Re-run with --apply (as root) to do it."

# node as systemd will find it: the unit runs "/usr/bin/env node" with systemd's default PATH, and
# ProtectHome hides a node under a home directory (nvm).
system_node() { PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin command -v node || true; }

case $ACTION in
install)
  [ -n "$CONFIG" ] && [ -n "$CREDENTIAL" ] || die "install needs --config and --credential"
  DIST=$REPO/apps/notifier/dist
  SRC_UNIT=$REPO/setup/systemd/aos-notifier.service

  echo "== 1. Credential (owner step, as the plane user, before this script)"
  owner_step "pnpm --filter @agent-plane/api rotate --name notifier --capabilities tasks.read"
  echo "   It writes api-credential.notifier.json beside the plane's own credential; pass that file as --credential."

  echo "== 2. Preflight"
  NODE=$(system_node)
  [ -n "$NODE" ] || die "no node on the system PATH (/usr/local/bin or /usr/bin); a node under a home directory is hidden from the unit"
  NODE_MAJOR=$("$NODE" -p 'process.versions.node.split(".")[0]')
  [ "$NODE_MAJOR" -ge 22 ] || die "node $NODE is version $NODE_MAJOR; the notifier needs 22 or later"
  SYSTEMD_VERSION=$(systemctl --version | awk 'NR==1 {print $2}')
  [ "${SYSTEMD_VERSION%%.*}" -ge 250 ] || die "systemd $SYSTEMD_VERSION is older than 250 (DynamicUser + LoadCredential)"
  [ -f "$DIST/main.js" ] || die "$DIST/main.js is missing; build first: pnpm --filter @agent-plane/notifier build"
  [ -f "$SRC_UNIT" ] || die "$SRC_UNIT is missing"
  for f in "$CONFIG" "$CREDENTIAL"; do [ -f "$f" ] && [ ! -L "$f" ] || die "$f must be a regular file"; done
  echo "   node $NODE (v$NODE_MAJOR), systemd $SYSTEMD_VERSION, dist $DIST"

  echo "== 3. Config and credential copies: $ETC_DIR (root, 0700) with files root 0600"
  run install -d -m 0700 -o root -g root "$ETC_DIR"
  run install -m 0600 -o root -g root "$CONFIG" "$ETC_DIR/notifier.json"
  run install -m 0600 -o root -g root "$CREDENTIAL" "$ETC_DIR/api-credential.notifier.json"
  # The same check the unit runs as ExecStartPre=+ on every start.
  run "$NODE" "$DIST/main.js" --check-sources --config "$ETC_DIR/notifier.json" --credential "$ETC_DIR/api-credential.notifier.json"

  echo "== 4. Code: $OPT_DIR (root-owned, not writable by the service)"
  run rm -rf "$OPT_DIR.new"
  run install -d -m 0755 -o root -g root "$OPT_DIR.new"
  run cp -r "$DIST/." "$OPT_DIR.new/"
  run chown -R root:root "$OPT_DIR.new"
  run chmod -R u=rwX,go=rX "$OPT_DIR.new"
  if [ -e "$OPT_DIR" ]; then run rm -rf "$OPT_DIR.prev"; run mv "$OPT_DIR" "$OPT_DIR.prev"; fi
  run mv "$OPT_DIR.new" "$OPT_DIR"

  echo "== 5. Unit"
  run install -m 0644 -o root -g root "$SRC_UNIT" "$UNIT_PATH"
  run systemd-analyze verify "$UNIT_PATH"
  run systemctl daemon-reload
  run systemctl restart "$UNIT"
  if [ "$ENABLE" = 1 ]; then run systemctl enable "$UNIT"; else echo "   not enabled at boot (add --enable once the activation evidence passes)"; fi

  echo "== 6. Check"
  if [ "$APPLY" = 1 ]; then
    for _ in $(seq 1 15); do
      if journalctl -q -o cat -u "$UNIT" --since "-1min" | grep -q "aos-notifier started"; then break; fi
      sleep 1
    done
    systemctl is-active "$UNIT" >/dev/null || { journalctl -q -o cat -u "$UNIT" -n 20; die "$UNIT is not active"; }
    journalctl -q -o cat -u "$UNIT" -n 5
    echo "   $UNIT is active. Follow it with: journalctl -u $UNIT -f"
  else
    echo "+ systemctl is-active $UNIT && journalctl -u $UNIT -n 5"
  fi
  ;;

rollback)
  echo "== 1. Stop and remove the unit"
  if [ "$APPLY" = 0 ] || [ -e "$UNIT_PATH" ] || systemctl cat "$UNIT" >/dev/null 2>&1; then
    run systemctl disable --now "$UNIT"
    run rm -f "$UNIT_PATH"
    run systemctl daemon-reload
    run systemctl reset-failed "$UNIT" || true
  else
    echo "   no $UNIT unit installed"
  fi
  echo "== 2. Remove the config and credential copies (they hold the sink secrets and the read secret)"
  run rm -rf "$ETC_DIR"
  echo "== 3. Remove the code"
  run rm -rf "$OPT_DIR" "$OPT_DIR.prev" "$OPT_DIR.new"
  echo "== 4. State (de-duplication record only, no secrets)"
  if [ "$PURGE_STATE" = 1 ]; then
    run rm -rf "${STATE_DIRS[@]}"
  else
    echo "   kept at ${STATE_DIRS[0]} (re-install resumes without repeating messages); --purge-state removes it"
  fi
  echo "== 5. Revoke the credential (owner step, as the plane user)"
  owner_step "mv ~/.agent-plane/personal/api-credential.notifier.json <a private place outside that directory>"
  echo "   The running plane drops a removed named credential on its next request; no plane restart."
  echo "   Confirm with one read using the old copy until the plane refuses it. Leave other credentials alone."
  echo "   Also revoke the sink side if the channel is retired: delete the ntfy topic or token, or the SMTP app password."
  ;;
*) usage ;;
esac
