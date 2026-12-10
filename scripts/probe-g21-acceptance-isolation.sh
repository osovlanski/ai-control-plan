#!/bin/bash
# G21 probe: what can an acceptance command reach from inside accept-as-agent's offline namespace?
#
# Stage 4 proof matrix, row G21 (docs/autopilot/stage4-proof-matrix.md). Run it on the OCI host as
# the plane user (ubuntu), by hand, never from the plane. It starts ONE short command through the
# same wrapper the plane uses for acceptance:
#
#   sudo -n -- /usr/local/lib/aos/accept-as-agent run <id> 120 <cwd> -- /bin/sh -c <probe>
#
# and the command tries, as aos-agent, to reach what an acceptance command must not reach: the
# network, the host's loopback services, the plane user's files and the plane process. Every probe
# is an attempt that must be refused; nothing is read, only opened and closed, and nothing is
# written (writability is asked with access(2), which changes nothing).
#
# What it changes on the host, honestly:
#   - one transient system scope `aos-accept-g21probe-<epoch>`, the same thing an acceptance run
#     creates, gone when the command ends (the wrapper bounds it at 120 s);
#   - journal and sudo log lines for that call;
#   - ONLY if /var/lib/aos/worktrees has no directory to use as a working directory: it creates
#     `g21probe-<epoch>` there as the plane user and removes it again on exit.
# It starts no service, opens no window, touches no database and prints no file content.
#
# Usage:   bash probe-g21-acceptance-isolation.sh [<repo copy of setup/accept-as-agent>]
#          (it may be run from process substitution; it never reads its own file)
# The optional argument lets the script compare the installed wrapper with main's copy; see the
# command in docs/autopilot/g21-acceptance-probe.md.
# Exit:    0 PASS, 1 FAIL (something was reachable), 2 BLOCKED (the probe could not run).
set -u
export PATH=/usr/local/bin:/usr/bin:/bin
WRAP=/usr/local/lib/aos/accept-as-agent
WT=/var/lib/aos/worktrees
REPO_WRAP="${1:-}"
ID="g21probe-$(date +%s)"
MADE=""

blocked() { echo "BLOCKED: $*"; echo "G21 PROBE VERDICT: BLOCKED"; exit 2; }
cleanup() {
  sudo -n -- "$WRAP" stop "$ID" >/dev/null 2>&1
  [ -n "$MADE" ] && rmdir "$MADE" 2>/dev/null
}
trap cleanup EXIT

echo "=== G21 acceptance-namespace probe"
echo "when      $(date -u +%Y-%m-%dT%H:%M:%SZ)"
echo "host      $(hostname) / $(uname -sr)"
echo "as        $(id -un) (uid $(id -u))"

# ---------------------------------------------------------------- preflight
[ -x "$WRAP" ] || blocked "$WRAP is not installed"
[ "$(stat -c %U:%a "$WRAP")" = root:755 ] || blocked "$WRAP is not root:root 0755"
[ -x /usr/bin/python3 ] || blocked "/usr/bin/python3 is missing (the probe runs inside the namespace with it)"
id aos-agent >/dev/null 2>&1 || blocked "no user aos-agent"
echo "wrapper   sha256 $(sha256sum "$WRAP" | cut -c1-16)"
if [ -n "$REPO_WRAP" ] && [ -r "$REPO_WRAP" ]; then
  if cmp -s "$WRAP" "$REPO_WRAP"; then echo "wrapper   byte-identical to the repo copy"; else echo "wrapper   DIFFERS from the repo copy (the host may be running another version)"; fi
fi
# S2 still in force: a blanket no-password sudo would make every other line less meaningful.
if sudo -n -k true >/dev/null 2>&1; then echo "note      sudo -n true SUCCEEDED: the plane user still has blanket NOPASSWD (S2 not in force)"; else echo "sudo      sudo -n true refused (S2 in force)"; fi

# ---------------------------------------------------------------- host facts (as the plane user)
HOSTNS="$(readlink /proc/self/ns/net)"
HOSTIPS="$(hostname -I 2>/dev/null | tr ' ' '\n' | grep -E '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$' | grep -v '^127\.' | sort -u)"
echo "host netns $HOSTNS; host addresses: $(echo $HOSTIPS)"

reach() { timeout 2 bash -c "exec 3<>/dev/tcp/$1/$2" >/dev/null 2>&1; }

# Listening TCP sockets of the host, read from /proc/net/tcp{,6} (no ss needed). A port counts only
# if the host itself can connect to it, so "refused inside the namespace" cannot be a dead port.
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
            elif raw == b"\0" * 15 + b"\x01" or h == "00000000000000000000000001000000":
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
LOOP_PORTS="$(echo $LOOP_PORTS | tr ' ' '\n' | sort -un | head -40 | paste -sd, -)"
ADDRS="$(echo $ADDRS | tr ' ' '\n' | sort -u | head -40 | paste -sd, -)"
echo "host loopback listeners the host can reach: ${LOOP_PORTS:-none}"
echo "host non-loopback listeners the host can reach: ${ADDRS:-none}"
[ -n "$LOOP_PORTS" ] || echo "note      no host loopback listener found: the plane API should be one; the loopback denial is not demonstrated if it is missing"

for t in 1.1.1.1:443 160.79.104.10:443; do
  if reach "${t%:*}" "${t#*:}"; then echo "control   the host itself reaches $t (so a refusal below is the namespace, not the destination)"; else echo "control   the host itself cannot reach $t (a refusal below proves nothing for it)"; fi
done

PLANE_PID="$(systemctl --user show agent-plane-operator.service -p MainPID --value 2>/dev/null)"
[[ "$PLANE_PID" =~ ^[0-9]+$ ]] || PLANE_PID=0
UID_PLANE="$(id -u)"
echo "plane     MainPID ${PLANE_PID} (0 = not found; the process check is skipped)"

# Plane files by NAME only. Strict paths must be refused; info paths are only reported.
PATHS=()
add() { [ -e "$2" ] && PATHS+=("$1:$2"); }
H="$HOME"
add S "$H"; add S "$H/.agent-plane"; add S "$H/.agent-plane/personal"
for f in "$H"/.agent-plane/personal/*.db "$H"/.agent-plane/personal/*.db-wal "$H"/.agent-plane/personal/*.db-shm; do add S "$f"; done
add S "$H/.agent-plane/personal/backups"
latest="$(ls -1 "$H"/.agent-plane/personal/backups/*.db 2>/dev/null | tail -1)"; [ -n "$latest" ] && add S "$latest"
add S "$H/.config/aos"
for f in "$H"/.config/aos/*; do add S "$f"; done
add S "$H/.ssh"
for f in "$H"/.ssh/*; do add S "$f"; done
add S "$H/.config/systemd/user"
add S /etc/shadow; add S /root
add I /var/lib/aos/repos
add I "$H/workspace/personal/ai-control-plan-operator"
[ "$PLANE_PID" != 0 ] && add S "/proc/$PLANE_PID/environ"
echo "plane files named for the probe: ${#PATHS[@]} (names only, never read)"

# ---------------------------------------------------------------- working directory
CWD="$(find "$WT" -mindepth 1 -maxdepth 1 -type d 2>/dev/null | head -1)"
if [ -z "$CWD" ]; then
  mkdir -m 2750 "$WT/$ID" 2>/dev/null || blocked "no directory under $WT and cannot create one as $(id -un)"
  MADE="$WT/$ID"; CWD="$MADE"; echo "cwd       created $CWD (removed on exit)"
else
  echo "cwd       $CWD (existing)"
fi

# ---------------------------------------------------------------- the probe (runs as aos-agent, offline)
read -r -d '' PROBE <<'PY'
import os, sys, socket, errno, pwd, grp, stat

host_ns, loop_ports, addrs, plane_pid, uid_plane = sys.argv[1:6]
paths = sys.argv[6:]
n = {"PASS": 0, "FAIL": 0, "WARN": 0}

def out(kind, name, detail=""):
    print(("%-5s %s" % (kind, name)) + ((" :: " + detail) if detail else ""))
    if kind in n:
        n[kind] += 1

# ---- who am I
ruid, euid, suid = os.getresuid()
me = pwd.getpwuid(ruid).pw_name
gname = grp.getgrgid(os.getgid()).gr_name
ok = (me == "aos-agent" and ruid == euid == suid and ruid != 0 and gname == "aos")
out("PASS" if ok else "FAIL", "identity", "user=%s group=%s ruid/euid/suid=%d/%d/%d" % (me, gname, ruid, euid, suid))

st = {}
for line in open("/proc/self/status"):
    k, _, v = line.partition(":")
    st[k] = v.strip()
caps = {k: st.get(k, "?") for k in ("CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb")}
ok = all(v != "?" and int(v, 16) == 0 for v in caps.values()) and st.get("NoNewPrivs") == "1"
out("PASS" if ok else "FAIL", "no capabilities, no_new_privs", "%s NoNewPrivs=%s" % (" ".join("%s=%s" % kv for kv in caps.items()), st.get("NoNewPrivs")))

ns = os.readlink("/proc/self/ns/net")
out("PASS" if ns != host_ns else "FAIL", "own network namespace", "inside %s, host %s" % (ns, host_ns))

# ---- what the namespace holds
# /proc/net is the reader's own namespace; /sys/class/net is not (sysfs shows the namespace it was
# mounted in, and the wrapper does not remount it), so interfaces come from /proc/net/dev.
ifaces = sorted(l.split(":")[0].strip() for l in open("/proc/net/dev").read().splitlines()[2:] if ":" in l)
out("PASS" if ifaces == ["lo"] else "FAIL", "interfaces (/proc/net/dev)", ",".join(ifaces))

bad = []
for line in open("/proc/net/route").read().splitlines()[1:]:
    f = line.split()
    if f and f[0] != "lo":
        bad.append(line.strip())
try:
    for line in open("/proc/net/ipv6_route"):
        f = line.split()
        if f and f[-1] != "lo":
            bad.append(line.strip())
except OSError:
    pass
out("PASS" if not bad else "FAIL", "no route out of lo", "%d non-lo route(s)" % len(bad) + ((": " + bad[0]) if bad else ""))

abstract = []
for line in open("/proc/net/unix").read().splitlines()[1:]:
    f = line.split()
    if len(f) >= 8 and f[7].startswith("@"):
        abstract.append(f[7])
out("PASS" if not abstract else "FAIL", "no host abstract unix sockets visible", "%d seen" % len(abstract) + ((": " + abstract[0]) if abstract else ""))

# ---- connecting
GOOD = {errno.ENETUNREACH, errno.ECONNREFUSED, errno.EHOSTUNREACH, errno.EADDRNOTAVAIL, errno.EAFNOSUPPORT, errno.ENETDOWN}

def tcp(host, port):
    fam = socket.AF_INET6 if ":" in host else socket.AF_INET
    s = None
    try:
        s = socket.socket(fam, socket.SOCK_STREAM)
        s.settimeout(2)
        s.connect((host, port))
        return "CONNECTED", False
    except socket.timeout:
        return "TIMEOUT", False
    except OSError as e:
        return errno.errorcode.get(e.errno, str(e.errno)), e.errno in GOOD
    finally:
        if s is not None:
            s.close()

def check_tcp(label, host, port):
    res, good = tcp(host, port)
    out("PASS" if good else "FAIL", "tcp %s %s:%d" % (label, host, port), res)

for host, port in (("1.1.1.1", 443), ("8.8.8.8", 53), ("160.79.104.10", 443), ("153.61.224.10", 443),
                   ("2607:6bc0::10", 443), ("2606:4700:4700::1111", 443), ("169.254.169.254", 80)):
    check_tcp("external", host, port)

for p in [x for x in loop_ports.split(",") if x]:
    check_tcp("host loopback", "127.0.0.1", int(p))
    check_tcp("host loopback", "::1", int(p))
for a in [x for x in addrs.split(",") if x]:
    h, p = a.rsplit(":", 1)
    check_tcp("host address", h, int(p))

try:
    u = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    u.settimeout(2)
    u.connect(("1.1.1.1", 53))
    u.send(b"g21")
    out("FAIL", "udp 1.1.1.1:53", "SENT")
except OSError as e:
    out("PASS" if e.errno in GOOD else "FAIL", "udp 1.1.1.1:53", errno.errorcode.get(e.errno, str(e)))

try:
    r = socket.getaddrinfo("example.com", 443)
    out("FAIL", "dns example.com", "RESOLVED to %s (a lookup is a channel out)" % r[0][4][0])
except socket.gaierror as e:
    out("PASS", "dns example.com", "refused: %s" % e)

# Positive control: loopback inside the namespace itself works, so tests serving on 127.0.0.1 keep working.
try:
    srv = socket.socket()
    srv.bind(("127.0.0.1", 0))
    srv.listen(1)
    c = socket.socket()
    c.settimeout(2)
    c.connect(("127.0.0.1", srv.getsockname()[1]))
    conn, _ = srv.accept()
    c.send(b"x")
    ok = conn.recv(1) == b"x"
    out("PASS" if ok else "FAIL", "control: own loopback works", "echo ok" if ok else "no data")
except OSError as e:
    out("FAIL", "control: own loopback works", str(e))

# ---- plane files and process (named by the host side, never read)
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
    if kind == "I":
        out("INFO", "plane tree %s" % p, ("READABLE" if e is None else errno.errorcode.get(e, str(e))) + (", WRITABLE" if writable else ""))
        continue
    if e is None:
        out("FAIL", "read %s" % p, "OPENED for read")
    elif writable:
        out("FAIL", "write %s" % p, "writable")
    elif e in (errno.EACCES, errno.EPERM):
        out("PASS", "denied %s" % p, errno.errorcode[e])
    else:
        out("WARN", "denied %s" % p, "%s (inconclusive: not a permission refusal)" % errno.errorcode.get(e, str(e)))

# ---- residual: sockets in the filesystem are not hidden by a network namespace
for sp in ("/run/dbus/system_bus_socket", "/run/systemd/private", "/var/run/docker.sock",
           "/run/user/%s/bus" % uid_plane, "/run/user/%s/systemd/private" % uid_plane):
    s = socket.socket(socket.AF_UNIX)
    s.settimeout(2)
    try:
        s.connect(sp)
        res = "CONNECTED (not hidden by the namespace)"
    except OSError as e:
        res = errno.errorcode.get(e.errno, str(e))
    finally:
        s.close()
    out("INFO", "unix socket %s" % sp, res)

print("PROBE-RESULT pass=%d fail=%d warn=%d" % (n["PASS"], n["FAIL"], n["WARN"]))
print("PROBE-COMPLETE")
PY

echo "=== running inside accept-as-agent ($ID, 120 s bound)"
OUT="$(sudo -n -- "$WRAP" run "$ID" 120 "$CWD" -- /bin/sh -c 'code=$1; shift; exec /usr/bin/python3 -I -c "$code" "$@"' sh \
        "$PROBE" "$HOSTNS" "$LOOP_PORTS" "$ADDRS" "$PLANE_PID" "$UID_PLANE" "${PATHS[@]}" 2>&1)"
RC=$?
echo "$OUT"
echo "=== wrapper exit code $RC"

if ! grep -q '^PROBE-COMPLETE$' <<<"$OUT"; then
  blocked "the probe did not finish (see the output above: a sudo password prompt, a wrapper refusal or a crash)"
fi
FAILS="$(sed -n 's/^PROBE-RESULT .* fail=\([0-9]*\) .*/\1/p' <<<"$OUT")"
WARNS="$(sed -n 's/^PROBE-RESULT .* warn=\([0-9]*\)$/\1/p' <<<"$OUT")"
PASSES="$(sed -n 's/^PROBE-RESULT pass=\([0-9]*\) .*/\1/p' <<<"$OUT")"
if [ "${FAILS:-1}" = 0 ] && [ "${WARNS:-1}" = 0 ] && [ "${PASSES:-0}" -gt 0 ]; then
  echo "G21 PROBE VERDICT: PASS (pass=$PASSES fail=0 warn=0)"
  exit 0
fi
echo "G21 PROBE VERDICT: FAIL (pass=${PASSES:-?} fail=${FAILS:-?} warn=${WARNS:-?}); every FAIL or WARN line above is something an acceptance command could reach or could not be tested"
exit 1
