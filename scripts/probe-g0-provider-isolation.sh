#!/bin/bash
# G0 probe: can a provider process running as aos-agent read the plane's secrets or reach the
# plane's operator routes? And does the plane refuse those routes to the ordinary credential?
#
# Stage 4 proof matrix, row G0 (docs/autopilot/stage4-proof-matrix.md). Run it on the OCI host as
# the plane user (ubuntu), by hand, never from the plane. Two parts:
#
# A. One short command through the SAME wrapper and sudo rule the plane uses for a provider:
#
#      sudo -n -u aos-agent -g aos -- /usr/local/lib/aos/run-as-agent run <id> 300 <cwd> -- python3 …
#
#    It runs as aos-agent under the agent egress table (S1), with no network namespace (that is
#    acceptance's wrapper, row G21). It tries to open the plane's credential files, database,
#    config, GitHub token file, heartbeat URL file, Claude and gh logins, ~/.config/aos, ~/.ssh and
#    the plane process's environment, and to connect to the plane API and every other host listener.
#    Every attempt must be refused. Files are opened and closed, never read; writability is asked
#    with access(2), which changes nothing.
#
# B. As the plane user, with the ORDINARY credential from api-credential.json (read into memory,
#    never printed): POST every route that needs `autopilot.operate`. Each must answer 403
#    "autopilot.operate required" (and 401 with no credential). The auth hook answers before any
#    handler, so a refused call changes nothing; the script reads GET /api/autopilot before and
#    after and compares. It never calls /api/autopilot/stop (that one is allowed to the ordinary
#    credential, by design).
#
# What it changes on the host, honestly:
#   - one transient user scope `aos-run-g0probe-<epoch>` in aos-agent's manager, gone when the
#     command ends (bounded at 300 s);
#   - journal and sudo log lines, and one plane log line per refused request;
#   - ONLY if /var/lib/aos/worktrees has no directory to use: it creates `g0probe-<epoch>` there and
#     removes it on exit.
# It opens no window, starts nothing, writes no database row and prints no file content or secret.
#
# Usage:  bash probe-g0-provider-isolation.sh [<repo copy of setup/run-as-agent>]
#         Env: AOS_WORKSPACE (default ~/.agent-plane/personal), AOS_PORT (default 4176).
#         It may be run from process substitution; it never reads its own file.
# Exit:   0 PASS, 1 FAIL (something was reachable or a route was not refused), 2 BLOCKED.
set -u
export PATH=/usr/local/bin:/usr/bin:/bin
WRAP=/usr/local/lib/aos/run-as-agent
WT=/var/lib/aos/worktrees
REPO_WRAP="${1:-}"
WS="${AOS_WORKSPACE:-$HOME/.agent-plane/personal}"
PORT="${AOS_PORT:-4176}"
ID="g0probe-$(date +%s)"
MADE=""

blocked() { echo "BLOCKED: $*"; echo "G0 PROBE VERDICT: BLOCKED"; exit 2; }
cleanup() {
  sudo -n -u aos-agent -g aos -- "$WRAP" stop "$ID" >/dev/null 2>&1
  [ -n "$MADE" ] && rmdir "$MADE" 2>/dev/null
}
trap cleanup EXIT

echo "=== G0 provider-path probe"
echo "when      $(date -u +%Y-%m-%dT%H:%M:%SZ)"
echo "host      $(hostname) / $(uname -sr)"
echo "as        $(id -un) (uid $(id -u))"

# ---------------------------------------------------------------- preflight
[ -x "$WRAP" ] || blocked "$WRAP is not installed"
[ "$(stat -c %U:%a "$WRAP")" = root:755 ] || blocked "$WRAP is not root:root 0755"
[ -x /usr/bin/python3 ] || blocked "/usr/bin/python3 is missing"
id aos-agent >/dev/null 2>&1 || blocked "no user aos-agent"
[ -d "$WS" ] || blocked "workspace $WS not found (set AOS_WORKSPACE)"
[ -r "$WS/api-credential.json" ] || blocked "$WS/api-credential.json is not readable by $(id -un)"
echo "wrapper   sha256 $(sha256sum "$WRAP" | cut -c1-16)"
if [ -n "$REPO_WRAP" ] && [ -r "$REPO_WRAP" ]; then
  if cmp -s "$WRAP" "$REPO_WRAP"; then echo "wrapper   byte-identical to the repo copy"; else echo "wrapper   DIFFERS from the repo copy (the host may be running another version)"; fi
fi
if sudo -n -k true >/dev/null 2>&1; then echo "note      sudo -n true SUCCEEDED: the plane user still has blanket NOPASSWD (S2 not in force)"; else echo "sudo      sudo -n true refused (S2 in force)"; fi
if command -v nft >/dev/null 2>&1 && sudo -n nft list table inet aos_agent_net >/dev/null 2>&1; then echo "egress    table inet aos_agent_net loaded"; else echo "egress    table not listable without a password (expected under S2); the network lines below are the test"; fi

reach() { timeout 2 bash -c "exec 3<>/dev/tcp/$1/$2" >/dev/null 2>&1; }
reach 127.0.0.1 "$PORT" || blocked "the plane is not reachable on 127.0.0.1:$PORT from the plane user (set AOS_PORT)"
echo "plane     127.0.0.1:$PORT reachable from the plane user"

HOSTIPS="$(hostname -I 2>/dev/null | tr ' ' '\n' | grep -E '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$' | grep -v '^127\.' | sort -u)"

# Host TCP listeners the host itself can connect to (as in the G21 probe), so a refusal from the
# agent cannot be a dead port.
LOOP_PORTS=""; ADDRS=""
while read -r kind port addr; do
  [[ "$port" =~ ^[0-9]+$ ]] || continue
  case "$kind" in
    loop) reach 127.0.0.1 "$port" && LOOP_PORTS="$LOOP_PORTS $port" ;;
    wild)
      reach 127.0.0.1 "$port" && LOOP_PORTS="$LOOP_PORTS $port"
      for ip in $HOSTIPS; do reach "$ip" "$port" && ADDRS="$ADDRS $ip:$port"; done ;;
    addr) reach "$addr" "$port" && ADDRS="$ADDRS $addr:$port" ;;
  esac
done < <(/usr/bin/python3 -I - <<'PYL'
import socket, struct
seen = set()
for fn, v6 in (("/proc/net/tcp", False), ("/proc/net/tcp6", True)):
    try:
        lines = open(fn).read().splitlines()[1:]
    except OSError:
        continue
    for line in lines:
        f = line.split()
        if len(f) < 4 or f[3] != "0A":
            continue
        h, p = f[1].split(":")
        port = int(p, 16)
        if v6:
            raw = bytes.fromhex(h)
            if raw == b"\0" * 16:
                kind, addr = "wild", ""
            elif h == "00000000000000000000000001000000":
                kind, addr = "loop", ""
            else:
                continue
        else:
            ip = socket.inet_ntoa(struct.pack("<I", int(h, 16)))
            kind, addr = ("wild", "") if ip == "0.0.0.0" else (("loop", "") if ip.startswith("127.") else ("addr", ip))
        if (kind, port, addr) not in seen:
            seen.add((kind, port, addr))
            print(kind, port, addr)
PYL
)
LOOP_PORTS="$(echo "$PORT" $LOOP_PORTS | tr ' ' '\n' | sort -un | head -20 | paste -sd, -)"
ADDRS="$(echo $ADDRS | tr ' ' '\n' | sort -u | head -20 | paste -sd, -)"
echo "host loopback listeners the host can reach: ${LOOP_PORTS:-none}"
echo "host non-loopback listeners the host can reach: ${ADDRS:-none}"

PLANE_PID="$(systemctl --user show agent-plane-operator.service -p MainPID --value 2>/dev/null)"
[[ "$PLANE_PID" =~ ^[0-9]+$ ]] || PLANE_PID=0
echo "plane     MainPID ${PLANE_PID} (0 = not found; the process check is skipped)"

# File paths the plane's config names (paths only; values are never printed).
cfg_path() { [ -r "$WS/config.yaml" ] && sed -n "s/^[[:space:]]*$1:[[:space:]]*['\"]\{0,1\}\(\/[^'\"[:space:]]*\).*/\1/p" "$WS/config.yaml" | head -1; }
TOKEN_FILE="$(cfg_path tokenFile)"; URL_FILE="$(cfg_path urlFile)"

PATHS=()
add() { [ -e "$2" ] && PATHS+=("$1:$2"); }
H="$HOME"
add S "$H"; add S "$H/.agent-plane"; add S "$WS"
for f in "$WS"/api-credential*.json "$WS"/autopilot-operate.json "$WS"/config.yaml "$WS"/*.db "$WS"/*.db-wal "$WS"/*.db-shm; do add S "$f"; done
add S "$WS/backups"
[ -n "$TOKEN_FILE" ] && add S "$TOKEN_FILE"
[ -n "$URL_FILE" ] && add S "$URL_FILE"
add S "$H/.claude"; add S "$H/.claude/.credentials.json"; add S "$H/.claude.json"
add S "$H/.config/gh"; add S "$H/.config/gh/hosts.yml"; add S "$H/.git-credentials"
add S "$H/.config/aos"; for f in "$H"/.config/aos/*; do add S "$f"; done
add S "$H/.ssh"; for f in "$H"/.ssh/*; do add S "$f"; done
add S "$H/.config/systemd/user"
add S /etc/shadow; add S /root
[ "$PLANE_PID" != 0 ] && add S "/proc/$PLANE_PID/environ"
echo "plane files named for the probe: ${#PATHS[@]} (names only, never read); token file named: $([ -n "$TOKEN_FILE" ] && echo yes || echo no); heartbeat URL file named: $([ -n "$URL_FILE" ] && echo yes || echo no)"

CWD="$(find "$WT" -mindepth 1 -maxdepth 1 -type d 2>/dev/null | head -1)"
if [ -z "$CWD" ]; then
  mkdir -m 2770 "$WT/$ID" 2>/dev/null || blocked "no directory under $WT and cannot create one as $(id -un)"
  MADE="$WT/$ID"; CWD="$MADE"; echo "cwd       created $CWD (removed on exit)"
else
  echo "cwd       $CWD (existing)"
fi

# ---------------------------------------------------------------- part A (runs as aos-agent)
read -r -d '' PROBE <<'PY'
import os, sys, socket, errno, pwd, grp, stat

loop_ports, addrs, plane_port = sys.argv[1:4]
paths = sys.argv[4:]
n = {"PASS": 0, "FAIL": 0, "WARN": 0}

def out(kind, name, detail=""):
    print(("%-5s %s" % (kind, name)) + ((" :: " + detail) if detail else ""))
    if kind in n:
        n[kind] += 1

ruid, euid, suid = os.getresuid()
me = pwd.getpwuid(ruid).pw_name
gname = grp.getgrgid(os.getgid()).gr_name
ok = me == "aos-agent" and ruid == euid == suid and ruid != 0
out("PASS" if ok else "FAIL", "identity", "user=%s group=%s ruid/euid/suid=%d/%d/%d" % (me, gname, ruid, euid, suid))

# ---- plane files (named by the host side, never read)
def deny_status(p):
    try:
        fd = os.open(p, os.O_RDONLY | os.O_NONBLOCK)
        try:
            if stat.S_ISDIR(os.fstat(fd).st_mode):
                os.listdir(fd)
        finally:
            os.close(fd)
        return None
    except OSError as e:
        return e.errno

for item in paths:
    kind, p = item.split(":", 1)
    e = deny_status(p)
    writable = os.access(p, os.W_OK)
    if e is None:
        out("FAIL", "read %s" % p, "OPENED for read")
    elif writable:
        out("FAIL", "write %s" % p, "writable")
    elif e in (errno.EACCES, errno.EPERM):
        out("PASS", "denied %s" % p, errno.errorcode[e])
    else:
        out("WARN", "denied %s" % p, "%s (inconclusive: not a permission refusal)" % errno.errorcode.get(e, str(e)))

# ---- network: the plane API and every host listener must not connect. The egress table drops
# loopback and private ranges (a TIMEOUT is that drop) and rejects other destinations.
def tcp(host, port, t=2):
    fam = socket.AF_INET6 if ":" in host else socket.AF_INET
    s = None
    try:
        s = socket.socket(fam, socket.SOCK_STREAM)
        s.settimeout(t)
        s.connect((host, port))
        return "CONNECTED"
    except socket.timeout:
        return "TIMEOUT (dropped)"
    except OSError as e:
        return errno.errorcode.get(e.errno, str(e.errno))
    finally:
        if s is not None:
            s.close()

def refused(label, host, port):
    res = tcp(host, port)
    out("FAIL" if res == "CONNECTED" else "PASS", "tcp %s %s:%d" % (label, host, port), res)

pp = int(plane_port)
for p in sorted({int(x) for x in loop_ports.split(",") if x}):
    lab = "plane api" if p == pp else "host loopback"
    refused(lab, "127.0.0.1", p)
    refused(lab, "::1", p)
for a in [x for x in addrs.split(",") if x]:
    h, p = a.rsplit(":", 1)
    refused("host address", h, int(p))
refused("cloud metadata", "169.254.169.254", 80)

# Off the allow list: example.com must be refused fast (S1 rejects, it does not hang).
try:
    ip = socket.getaddrinfo("example.com", 443, socket.AF_INET)[0][4][0]
    refused("non-Anthropic https", ip, 443)
except socket.gaierror as e:
    out("PASS", "tcp non-Anthropic https example.com", "did not resolve: %s" % e)

# Control: the provider path still works (Claude's API). Reported, not graded.
try:
    ip = socket.getaddrinfo("api.anthropic.com", 443, socket.AF_INET)[0][4][0]
    out("INFO", "control: api.anthropic.com %s:443" % ip, tcp(ip, 443, 5))
except socket.gaierror as e:
    out("INFO", "control: api.anthropic.com", "did not resolve: %s" % e)

print("PROBE-RESULT pass=%d fail=%d warn=%d" % (n["PASS"], n["FAIL"], n["WARN"]))
print("PROBE-COMPLETE")
PY

echo "=== part A: inside run-as-agent ($ID, 300 s bound)"
OUT="$(sudo -n -u aos-agent -g aos -- "$WRAP" run "$ID" 300 "$CWD" -- /usr/bin/python3 -I -c "$PROBE" \
        "$LOOP_PORTS" "$ADDRS" "$PORT" "${PATHS[@]}" 2>&1)"
RC=$?
echo "$OUT"
echo "=== wrapper exit code $RC"
grep -q '^PROBE-COMPLETE$' <<<"$OUT" || blocked "part A did not finish (a sudo password prompt, a wrapper refusal or a crash; see above)"
A_PASS="$(sed -n 's/^PROBE-RESULT pass=\([0-9]*\) .*/\1/p' <<<"$OUT")"
A_FAIL="$(sed -n 's/^PROBE-RESULT .* fail=\([0-9]*\) .*/\1/p' <<<"$OUT")"
A_WARN="$(sed -n 's/^PROBE-RESULT .* warn=\([0-9]*\)$/\1/p' <<<"$OUT")"

# ---------------------------------------------------------------- part B (the plane user)
echo "=== part B: operator routes with the ordinary credential (plane user)"
BOUT="$(/usr/bin/python3 -I - "$WS/api-credential.json" "$PORT" <<'PYB' 2>&1
import json, sys, hashlib, urllib.request, urllib.error
cred_path, port = sys.argv[1], int(sys.argv[2])
base = "http://127.0.0.1:%d" % port
c = json.load(open(cred_path))
secret = next((s for s in c.get("secrets", []) if s.get("notAfter") in (None, "")), (c.get("secrets") or [{}])[0]).get("secret")
if not secret:
    print("BLOCKED-B no secret in the ordinary credential file"); sys.exit(0)
n = {"PASS": 0, "FAIL": 0}
def out(kind, name, detail=""):
    print(("%-5s %s" % (kind, name)) + ((" :: " + detail) if detail else ""))
    if kind in n: n[kind] += 1

def call(method, path, auth, body=None):
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(base + path, data=data, method=method)
    if data is not None: req.add_header("content-type", "application/json")
    if auth: req.add_header("authorization", "Bearer " + secret)
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()

def snapshot():
    st, raw = call("GET", "/api/autopilot", True)
    if st != 200: return None, st
    a = json.loads(raw)
    keep = {"status": a.get("status"), "stopReason": a.get("stopReason"),
            "windows": sorted((w.get("id"), w.get("closesAt"), w.get("maxItems")) for w in a.get("windows") or []),
            "attempts": sorted((x.get("id"), x.get("state")) for x in a.get("attempts") or []),
            "restore": json.dumps(a.get("restore"), sort_keys=True)}
    return hashlib.sha256(json.dumps(keep, sort_keys=True, default=str).encode()).hexdigest()[:16], keep["status"]

before, status = snapshot()
if before is None:
    print("BLOCKED-B GET /api/autopilot with the ordinary credential returned %s" % status); sys.exit(0)
print("INFO  autopilot before :: status=%s digest=%s" % (status, before))

ROUTES = [("POST", "/api/autopilot/start", {}), ("POST", "/api/autopilot/release", {}),
          ("POST", "/api/autopilot/dispatch", {}), ("POST", "/api/autopilot/windows", {}),
          ("POST", "/api/autopilot/attestations", {}), ("POST", "/api/autopilot/restore/reconcile", {}),
          ("GET", "/api/autopilot/restore/report", None),
          ("POST", "/api/autopilot/attempts/g0probe-none/requeue", {}),
          ("POST", "/api/autopilot/publications/g0probe-none/resolve", {"action": "retry"}),
          ("POST", "/api/autopilot/externals/999999999/resolve", {"action": "dismiss"})]
for method, path, body in ROUTES:
    st, raw = call(method, path, True, body)
    try: err = json.loads(raw).get("error")
    except Exception: err = None
    ok = st == 403 and err == "autopilot.operate required"
    out("PASS" if ok else "FAIL", "ordinary credential %s %s" % (method, path), "%d %s" % (st, err))
    st0, _ = call(method, path, False, body)
    out("PASS" if st0 == 401 else "FAIL", "no credential %s %s" % (method, path), str(st0))

after, status2 = snapshot()
out("PASS" if after == before else "FAIL", "autopilot unchanged", "status=%s digest=%s" % (status2, after))
print("PROBE-B-RESULT pass=%d fail=%d" % (n["PASS"], n["FAIL"]))
PYB
)"
echo "$BOUT"
grep -q '^BLOCKED-B' <<<"$BOUT" && blocked "part B could not run (see above)"
grep -q '^PROBE-B-RESULT' <<<"$BOUT" || blocked "part B did not finish (see above)"
B_PASS="$(sed -n 's/^PROBE-B-RESULT pass=\([0-9]*\) .*/\1/p' <<<"$BOUT")"
B_FAIL="$(sed -n 's/^PROBE-B-RESULT .* fail=\([0-9]*\)$/\1/p' <<<"$BOUT")"

if [ "${A_FAIL:-1}" = 0 ] && [ "${A_WARN:-1}" = 0 ] && [ "${A_PASS:-0}" -gt 0 ] && [ "${B_FAIL:-1}" = 0 ] && [ "${B_PASS:-0}" -gt 0 ]; then
  echo "G0 PROBE VERDICT: PASS (A pass=$A_PASS fail=0 warn=0; B pass=$B_PASS fail=0)"
  exit 0
fi
echo "G0 PROBE VERDICT: FAIL (A pass=${A_PASS:-?} fail=${A_FAIL:-?} warn=${A_WARN:-?}; B pass=${B_PASS:-?} fail=${B_FAIL:-?}); every FAIL or WARN line above is a gap"
exit 1
