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

echo "== boot scratch plane on 127.0.0.1:$PORT (home $scratch)"
# Empty environment, as in the restore drill (daily-readiness.md section 3): nothing from the
# caller's shell (tokens, provider keys, AGENT_PLANE_*) reaches the scratch plane.
( cd "$repo/apps/api" && exec env -i \
    PATH="$PATH" HOME="$scratch/home" TMPDIR="$scratch" \
    AGENT_PLANE_HOME="$scratch/plane" AGENT_PLANE_WORKSPACE=deploy-readiness \
    AGENT_PLANE_PROVIDER_SCOPES=off \
    "$tsx" src/index.ts ) > "$log" 2>&1 &
pid=$!
echo "INFO  plane pid $pid"

PORT="$PORT" WAIT="$WAIT" OP="$repo" SECTIONS="1 2 4" STAMP=require MARKERS="" \
  bash "$repo/scripts/verify-deploy.sh" "$EXPECTED"
verify=$?

echo "== shutdown"
shutdown=0
if kill -0 "$pid" 2>/dev/null; then
  kill -TERM "$pid"
  for _ in $(seq 1 30); do kill -0 "$pid" 2>/dev/null || break; sleep 1; done
  if kill -0 "$pid" 2>/dev/null; then
    echo "FAIL  plane did not exit within 30 s of SIGTERM"; shutdown=1
  else
    wait "$pid"; code=$?
    [ "$code" -eq 0 ] && echo "PASS  plane exited 0 on SIGTERM" || { echo "FAIL  plane exited $code on SIGTERM"; shutdown=1; }
  fi
else
  wait "$pid"; code=$?
  echo "FAIL  plane was no longer running before shutdown (exit $code)"; shutdown=1
fi
pid=""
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
