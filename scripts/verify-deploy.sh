#!/usr/bin/env bash
# Post-deploy check: does the Plane on this box run the expected checkout WITH its web build, and is
# it ready for a manual phone test? Read-only: changes nothing, calls no provider, reads no
# credential file. Run it by hand on the box after every deploy (docs/autopilot/runbook.md,
# section 8). Never run from the plane.
#
# Usage:   bash scripts/verify-deploy.sh [EXPECTED_SHA]      (default: the checkout's own HEAD)
# Env:     OP            checkout dir (default $HOME/workspace/personal/ai-control-plan-operator)
#          UNIT          systemd user unit (default agent-plane-operator.service)
#          PORT          local API port (default 4176)
#          REMOTE_PORT   Tailscale-served listener port (default 4177)
#          WAIT          seconds to wait for PORT to answer after a restart (default 90; boot via tsx ~35 s)
#          EXPECT_API    optional API version to compare with the checkout's CONTROL_PLANE_API_VERSION
#          MARKERS       web strings the build must contain, "|"-separated
#                        (default: Private link|Conversations|Mission details|fit: decided per mission)
# Exit:    0 PASS (WARN lines are advisory)   1 FAIL   2 BLOCKED (a needed tool or checkout is missing)
set -u
OP="${OP:-$HOME/workspace/personal/ai-control-plan-operator}"
UNIT="${UNIT:-agent-plane-operator.service}"
PORT="${PORT:-4176}"
REMOTE_PORT="${REMOTE_PORT:-4177}"
WAIT="${WAIT:-90}"
EXPECT_API="${EXPECT_API:-}"
MARKERS="${MARKERS:-Private link|Conversations|Mission details|fit: decided per mission}"

pass=0; fail=0; warn=0
ok()   { echo "PASS  $*"; pass=$((pass+1)); }
bad()  { echo "FAIL  $*"; fail=$((fail+1)); }
soft() { echo "WARN  $*"; warn=$((warn+1)); }

for tool in git curl systemctl grep date; do
  command -v "$tool" >/dev/null 2>&1 || { echo "BLOCKED  missing tool: $tool"; exit 2; }
done
[ -d "$OP/.git" ] || [ -f "$OP/.git" ] || { echo "BLOCKED  not a checkout: $OP"; exit 2; }
EXPECTED="${1:-$(git -C "$OP" rev-parse HEAD)}"
tmp=$(mktemp) || { echo "BLOCKED  mktemp failed"; exit 2; }
trap 'rm -f "$tmp"' EXIT

echo "== 1. checkout"
head_sha=$(git -C "$OP" rev-parse HEAD)
case "$head_sha" in "$EXPECTED"*) ok "HEAD ${head_sha:0:7} matches expected $EXPECTED" ;; *) bad "HEAD ${head_sha:0:7}, expected $EXPECTED" ;; esac
[ -z "$(git -C "$OP" status --porcelain)" ] && ok "working tree clean" || bad "working tree has local changes"
declared=$(grep -o 'CONTROL_PLANE_API_VERSION = "[^"]*"' "$OP/packages/core/src/contracts.ts" 2>/dev/null | grep -o '"[^"]*"' | tr -d '"')
if [ -z "$declared" ]; then
  soft "could not read CONTROL_PLANE_API_VERSION from packages/core/src/contracts.ts"
else
  echo "INFO  checkout declares API version $declared"
  if [ -n "$EXPECT_API" ]; then
    [ "$declared" = "$EXPECT_API" ] && ok "declared API $declared matches EXPECT_API" || bad "declared API $declared, EXPECT_API=$EXPECT_API"
  fi
fi

echo "== 2. web build on disk"
DIST="$OP/apps/web/dist"
dist_ts=0
if [ -f "$DIST/index.html" ]; then
  ok "dist/index.html exists"
  commit_ts=$(git -C "$OP" log -1 --format=%ct HEAD)
  dist_ts=$(date -r "$DIST/index.html" +%s)
  [ "$dist_ts" -ge "$commit_ts" ] && ok "build is newer than the checked-out commit" || bad "dist is OLDER than HEAD: rebuild the web (pnpm --filter @agent-plane/web build)"
  js=$(ls "$DIST"/assets/*.js 2>/dev/null)
  if [ -z "$js" ]; then bad "no JS bundle in dist/assets"; else
    IFS='|' read -r -a marks <<< "$MARKERS"
    for m in "${marks[@]}"; do
      # shellcheck disable=SC2086
      grep -qF -- "$m" $js && ok "bundle contains \"$m\"" || bad "bundle lacks \"$m\" (old web build?)"
    done
  fi
else
  bad "dist/index.html missing"
fi

echo "== 3. service"
state=$(systemctl --user show "$UNIT" -p ActiveState --value 2>/dev/null)
restarts=$(systemctl --user show "$UNIT" -p NRestarts --value 2>/dev/null)
since=$(systemctl --user show "$UNIT" -p ActiveEnterTimestamp --value 2>/dev/null)
[ "$state" = "active" ] && ok "$UNIT active" || bad "$UNIT is ${state:-unknown}"
[ "$restarts" = "0" ] && ok "NRestarts=0" || bad "NRestarts=${restarts:-unknown}"
if [ -n "$since" ] && [ -f "$DIST/index.html" ]; then
  since_ts=$(date -d "$since" +%s 2>/dev/null || echo 0)
  [ "$since_ts" -ge "$dist_ts" ] && ok "service started after the build ($since)" || bad "service started BEFORE the build: restart it"
  errs=$(journalctl --user -u "$UNIT" --since "$since" -p err --no-pager 2>/dev/null | grep -vc '^-- ')
  [ "${errs:-0}" -eq 0 ] && ok "no error-level journal lines since start" || soft "$errs error-level journal lines since start (journalctl --user -u $UNIT -p err)"
fi

echo "== 4. what the listener actually serves"
base="http://127.0.0.1:$PORT"
code=000
waited=0
while :; do
  code=$(curl -s -o "$tmp" -w '%{http_code}' --max-time 5 "$base/" 2>/dev/null || true)
  [ "$code" != "000" ] && break
  [ "$waited" -ge "$WAIT" ] && break
  sleep 3; waited=$((waited+3))
done
[ "$waited" -gt 0 ] && echo "INFO  waited ${waited}s for :$PORT to answer"
if [ "$code" = "200" ]; then
  ok "GET / returns 200"
  served=$(grep -o '/assets/index-[^"]*\.js' "$tmp" | head -1)
  built=$(grep -o '/assets/index-[^"]*\.js' "$DIST/index.html" 2>/dev/null | head -1)
  [ -n "$served" ] && [ "$served" = "$built" ] && ok "served bundle = built bundle ($served)" || bad "served bundle '$served' differs from built '$built'"
  [ -n "$served" ] && [ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$base$served")" = "200" ] && ok "bundle URL returns 200" || bad "bundle URL not served"
elif [ "$code" = "000" ]; then
  bad "nothing answered on :$PORT within ${WAIT}s"
else
  bad "GET / returned $code"
fi
[ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$base/api/health")" = "401" ] && ok "anonymous /api/health is 401 (auth in force)" || bad "anonymous /api/health is not 401"

echo "== 5. phone path (advisory, never fails the run)"
# A direct loopback hit on the remote listener returns 403 by design: it only answers requests that
# arrive through Tailscale Serve with the private host name. So 403 here is expected, not a fault.
rc=$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "http://127.0.0.1:$REMOTE_PORT/" 2>/dev/null || true)
case "$rc" in
  200) ok "remote listener :$REMOTE_PORT serves /" ;;
  403) ok "remote listener :$REMOTE_PORT answers 403 on a direct loopback hit (by design)" ;;
  *)   soft "remote listener :$REMOTE_PORT returned $rc" ;;
esac
if command -v tailscale >/dev/null 2>&1; then
  tailscale serve status 2>/dev/null | grep -q "$REMOTE_PORT" && ok "Tailscale Serve proxies to :$REMOTE_PORT" || soft "Tailscale Serve does not show :$REMOTE_PORT"
else soft "tailscale CLI not found"; fi
echo "INFO  the real phone check stays manual: open the private link on the phone."

echo
echo "result: $pass pass, $fail fail, $warn warn"
if [ "$fail" -eq 0 ]; then echo "VERDICT: PASS - ready for the manual phone test"; exit 0; fi
echo "VERDICT: FAIL - do not start the phone test; fix the FAIL lines or roll back"; exit 1
