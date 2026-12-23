#!/usr/bin/env bash
# Deploy readiness, phase 0 (docs/autopilot/deploy-pipeline-design.md section 7): boots a scratch
# plane from this checkout on loopback with a throwaway home, runs scripts/verify-deploy.sh sections
# 1, 2 and 4 against it, then stops it with SIGTERM. Run by .github/workflows/deploy-readiness.yml;
# runs the same way on a laptop or in a cloud container. Never point it at the live plane's home.
#
# It needs an installed checkout (pnpm install --frozen-lockfile) and a stamped web build
# (pnpm --filter @agent-plane/web build). It contacts no host, reads no credential and holds no
# secret: the scratch plane has no assistants, no GitHub token and an empty database.
#
# Usage:   bash scripts/deploy-readiness.sh [EXPECTED_SHA]     (default: the checkout's HEAD)
# Env:     PORT       loopback port for the scratch plane (default 4186, the restore drill's port)
#          WAIT       seconds verify-deploy waits for the listener (default 120)
#          KEEP_HOME  1 keeps the temporary home for inspection (default: deleted)
# Exit:    0 PASS   1 FAIL   2 BLOCKED (verify-deploy could not judge, or the setup is missing)
set -u
repo=$(cd "$(dirname "$0")/.." && pwd)
PORT="${PORT:-4186}"
WAIT="${WAIT:-120}"
EXPECTED="${1:-$(git -C "$repo" rev-parse HEAD)}"
tsx="$repo/apps/api/node_modules/.bin/tsx"

[ -x "$tsx" ] || { echo "BLOCKED  $tsx missing: run pnpm install --frozen-lockfile"; exit 2; }
[ -f "$repo/apps/web/dist/index.html" ] || { echo "BLOCKED  no web build: run pnpm --filter @agent-plane/web build"; exit 2; }
if curl -s -o /dev/null --max-time 2 "http://127.0.0.1:$PORT/"; then
  echo "BLOCKED  something already answers on 127.0.0.1:$PORT; pick another PORT"; exit 2
fi

scratch=$(mktemp -d "${TMPDIR:-/tmp}/deploy-readiness.XXXXXX") || { echo "BLOCKED  mktemp failed"; exit 2; }
chmod 700 "$scratch"
mkdir -p "$scratch/home" "$scratch/plane/deploy-readiness"
log="$scratch/plane.log"
pid=""
cleanup() {
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then kill -KILL "$pid" 2>/dev/null; fi
  if [ "${KEEP_HOME:-0}" = "1" ]; then echo "INFO  kept $scratch"; else rm -rf "$scratch"; fi
}
trap cleanup EXIT

# A partial config keeps every other default of a non-personal workspace: no assistants.
printf 'api:\n  host: 127.0.0.1\n  port: %s\n' "$PORT" > "$scratch/plane/deploy-readiness/config.yaml"

# Empty environment, as in the restore drill (daily-readiness.md section 3): nothing from the
# caller's shell (tokens, provider keys, AGENT_PLANE_*) reaches the scratch plane.
# It execs, so call it only inside a subshell: the subshell's pid is then the program's own.
plane_env() {
  exec env -i PATH="$PATH" HOME="$scratch/home" TMPDIR="$scratch" \
    AGENT_PLANE_HOME="$scratch/plane" AGENT_PLANE_WORKSPACE=deploy-readiness \
    AGENT_PLANE_PROVIDER_SCOPES=off "$@"
}
boot() {  # $1 = log file
  ( cd "$repo/apps/api" && plane_env "$tsx" src/index.ts ) > "$1" 2>&1 &
  pid=$!
  echo "INFO  plane pid $pid"
}
# Stops the plane with SIGTERM. Prints PASS/FAIL and returns 1 when it did not exit 0 in 30 s.
stop_plane() {
  if ! kill -0 "$pid" 2>/dev/null; then
    wait "$pid"; local code=$?; pid=""
    echo "FAIL  plane was no longer running before shutdown (exit $code)"; return 1
  fi
  kill -TERM "$pid"
  for _ in $(seq 1 30); do kill -0 "$pid" 2>/dev/null || break; sleep 1; done
  if kill -0 "$pid" 2>/dev/null; then echo "FAIL  plane did not exit within 30 s of SIGTERM"; return 1; fi
  wait "$pid"; local code=$?; pid=""
  if [ "$code" -eq 0 ]; then echo "PASS  plane exited 0 on SIGTERM"; else echo "FAIL  plane exited $code on SIGTERM"; return 1; fi
}
listening() {  # waits up to WAIT seconds for any HTTP answer on the port
  for _ in $(seq 1 "$WAIT"); do
    curl -s -o /dev/null --max-time 2 "http://127.0.0.1:$PORT/" && return 0
    kill -0 "$pid" 2>/dev/null || return 1
    sleep 1
  done
  return 1
}
workspace_cmd() {
  ( cd "$repo/apps/api" && plane_env AOS_WORKSPACE_SECRET="$(cat "$scratch/workspace-secret")" \
      "$tsx" src/bin/workspace.ts "$@" )
}

echo "== boot scratch plane on 127.0.0.1:$PORT (home $scratch)"
boot "$scratch/setup.log"
listening || { echo "BLOCKED  the scratch plane did not come up"; tail -n 40 "$scratch/setup.log"; exit 2; }

# Since #592 main boots guarded: with no admission state the plane serves diagnostics only (GET / is
# 503). Give the scratch workspace the owner's one-time set-up, as the first-upgrade rehearsal does:
# stop, make a workspace secret (scratch only, never printed), initialize, start, reopen. A build
# that does not enforce admission skips this and is verified from its first boot.
if grep -q 'admission uninitialized' "$scratch/setup.log"; then
  echo "== guarded build: set up workspace admission on the scratch home"
  stop_plane || { tail -n 40 "$scratch/setup.log"; echo "READINESS: FAIL (set-up boot did not stop cleanly)"; exit 1; }
  ( cd "$repo/apps/api" && plane_env "$tsx" src/bin/rotate-operate-secret.ts --workspace ) | tail -n 1 > "$scratch/workspace-secret"
  chmod 600 "$scratch/workspace-secret"
  workspace_cmd initialize --reason first-setup | grep -q 'deploy-readiness: closed' \
    || { echo "BLOCKED  workspace initialize did not end closed"; exit 2; }
  boot "$log"
  listening || { echo "BLOCKED  the scratch plane did not come up after initialize"; tail -n 40 "$log"; exit 2; }
  seen=$(workspace_cmd status | sed -n 's/^deploy-readiness: closed, position \([^,]*\),.*/\1/p')
  if [ -n "$seen" ] && workspace_cmd reopen --seen "$seen" --reason readiness | grep -q 'New work is accepted'; then
    echo "PASS  admission set up and reopened (position $seen)"
  else
    echo "FAIL  could not reopen the scratch workspace"; tail -n 40 "$log"; exit 1
  fi
else
  log="$scratch/setup.log"
fi

PORT="$PORT" WAIT="$WAIT" OP="$repo" SECTIONS="1 2 4" STAMP=require MARKERS="" \
  bash "$repo/scripts/verify-deploy.sh" "$EXPECTED"
verify=$?

echo "== shutdown"
shutdown=0
stop_plane || shutdown=1
# pino levels: 50 error, 60 fatal. Plain-text crash output (a stack trace) also counts.
errors=$(grep -cE '"level":(50|60)|^(Error|TypeError|SyntaxError)|Unhandled|ERR_' "$log" || true)
if [ "${errors:-0}" -eq 0 ]; then echo "PASS  no error-level lines in the plane log"; else
  echo "FAIL  $errors error-level lines in the plane log"; shutdown=1
fi
if [ "$verify" -ne 0 ] || [ "$shutdown" -ne 0 ]; then
  echo "== plane log (last 60 lines)"; tail -n 60 "$log"
fi

echo
if [ "$verify" -eq 2 ]; then echo "READINESS: BLOCKED (verify-deploy exit 2)"; exit 2; fi
if [ "$verify" -eq 0 ] && [ "$shutdown" -eq 0 ]; then echo "READINESS: PASS"; exit 0; fi
echo "READINESS: FAIL (verify-deploy exit $verify, shutdown $([ "$shutdown" -eq 0 ] && echo ok || echo failed))"
exit 1
