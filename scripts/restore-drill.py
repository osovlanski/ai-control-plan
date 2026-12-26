#!/usr/bin/env python3
"""Restore drill: proves that a plane backup restores to a working plane, without touching the live one.

Usage: python3 restore-drill.py --release <checkout> [--home ~/.agent-plane/personal] [--backup <file.db>]

Copies the newest backup and its manifest to a 0700 scratch directory, restores it there with the
release's own backup CLI, boots that release on a spare loopback port and checks it through the API.
The scratch plane has no assistants, repositories, tokens or notifications, and it runs under
Landlock (no root needed): it can write only inside the scratch directory, cannot read the live
home, cannot open a TCP connection, may listen only on its own port, and cannot signal other
processes. If that sandbox cannot be proven first, nothing is restored or started (exit 2).
Prints counts and verdicts, never database contents. The scratch directory is always deleted.
Exit: 0 PASS, 1 FAIL, 2 BLOCKED.
"""
import argparse, ctypes, hashlib, json, os, re, shutil, signal, socket, sqlite3, subprocess, sys, tempfile, time, urllib.error, urllib.request

READ = 1 << 0 | 1 << 2 | 1 << 3                    # execute, read file, read dir
FS_ALL = (1 << 16) - 1                             # every file right of ABI 5
FILE_ONLY = 1 << 0 | 1 << 1 | 1 << 2 | 1 << 14 | 1 << 15
SYSTEM = ["/usr", "/bin", "/sbin", "/lib", "/lib64", "/etc", "/proc", "/sys", "/dev"]


def confine(readable, writable, port):
    """Runs in the child before exec. Raises when any part of the sandbox is missing."""
    libc = ctypes.CDLL(None, use_errno=True)

    def call(nr, *args):
        r = libc.syscall(ctypes.c_long(nr), *args)
        if r < 0:
            raise OSError(ctypes.get_errno(), f"landlock syscall {nr} failed")
        return r

    if call(444, None, ctypes.c_size_t(0), ctypes.c_uint32(1)) < 6:
        raise RuntimeError("Landlock ABI 6 or newer is needed")
    # handled: all file access, TCP bind and connect; scoped: abstract sockets and signals
    attr = (ctypes.c_uint64 * 3)(FS_ALL, 3, 3)
    rules = call(444, ctypes.byref(attr), ctypes.c_size_t(24), ctypes.c_uint32(0))

    class PathRule(ctypes.Structure):
        _pack_ = 1
        _fields_ = [("access", ctypes.c_uint64), ("fd", ctypes.c_int32)]

    for paths, access in ((readable, READ), (writable, FS_ALL)):
        for p in paths:
            if not os.path.exists(p):
                continue
            fd = os.open(p, os.O_PATH)
            rule = PathRule(access if os.path.isdir(p) else access & FILE_ONLY, fd)
            call(445, rules, ctypes.c_int(1), ctypes.byref(rule), ctypes.c_uint32(0))
            os.close(fd)
    net = (ctypes.c_uint64 * 2)(1, port)           # bind this one port; connect nowhere
    call(445, rules, ctypes.c_int(2), ctypes.byref(net), ctypes.c_uint32(0))
    if libc.prctl(38, 1, 0, 0, 0) != 0:
        raise RuntimeError("no_new_privs failed")
    call(446, rules, ctypes.c_uint32(0))


class Blocked(Exception):
    pass


failures = []
def check(ok, text):
    print(("PASS  " if ok else "FAIL  ") + text, flush=True)
    if not ok:
        failures.append(text)
    return ok


def sha256(path):
    with open(path, "rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def table_counts(path, immutable=False):
    db = sqlite3.connect(f"file:{path}?mode=ro" + ("&immutable=1" if immutable else ""), uri=True)
    try:
        names = [r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")]
        return {n: db.execute(f'SELECT count(*) FROM "{n}"').fetchone()[0] for n in names}
    finally:
        db.close()


def digest(path, sql, immutable=False):
    db = sqlite3.connect(f"file:{path}?mode=ro" + ("&immutable=1" if immutable else ""), uri=True)
    try:
        h = hashlib.sha256()
        for row in db.execute(sql):
            h.update(repr(row).encode())
        return h.hexdigest()
    finally:
        db.close()


def live_state(home, unit):
    show = subprocess.run(["systemctl", "--user", "show", unit, "-p", "ActiveState,MainPID,NRestarts"], capture_output=True, text=True)
    trees = os.path.join(home, "worktrees")
    return {
        "service": show.stdout.strip() if show.returncode == 0 else "no systemd",
        "worktrees": sorted(os.listdir(trees)) if os.path.isdir(trees) else [],
        "marker": os.path.exists(os.path.join(home, "restored_at.json")),
        "backups": sorted((n, os.stat(os.path.join(home, "backups", n)).st_size, os.stat(os.path.join(home, "backups", n)).st_mtime_ns) for n in os.listdir(os.path.join(home, "backups"))),
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--release", required=True)
    ap.add_argument("--home", default=os.path.expanduser("~/.agent-plane/personal"))
    ap.add_argument("--backup")
    ap.add_argument("--unit", default="agent-plane-operator.service")
    ap.add_argument("--port", type=int, default=4186)
    o = ap.parse_args()
    release, home = os.path.realpath(o.release), os.path.realpath(o.home)
    api = os.path.join(release, "apps/api")
    node = os.path.realpath(shutil.which("node") or "")
    workspace = os.path.basename(home)
    if not os.path.isfile(node) or not os.path.isdir(os.path.join(api, "node_modules")):
        raise Blocked("node or the release's node_modules is missing")
    with socket.socket() as s:
        if s.connect_ex(("127.0.0.1", o.port)) == 0:
            raise Blocked(f"port {o.port} is in use")

    folder = os.path.join(home, "backups")
    names = sorted(n for n in os.listdir(folder) if re.fullmatch(r"agent-plane-\d{8}T\d{6}Z\.db", n))
    if not o.backup and not names:
        raise Blocked("no backup found")
    source = os.path.realpath(o.backup) if o.backup else os.path.join(folder, names[-1])
    before = live_state(home, o.unit)
    started = time.time()
    scratch = os.path.realpath(tempfile.mkdtemp(prefix="restore-drill."))  # 0700
    plane = os.path.join(scratch, "plane", workspace)
    db = os.path.join(plane, "agent-plane.db")
    server = None
    env = {"PATH": os.path.dirname(node) + ":/usr/bin:/bin", "HOME": os.path.join(scratch, "home"), "TMPDIR": os.path.join(scratch, "tmp"), "LANG": "C.UTF-8",
           "AGENT_PLANE_HOME": os.path.join(scratch, "plane"), "AGENT_PLANE_WORKSPACE": workspace, "AGENT_PLANE_PROVIDER_SCOPES": "off"}
    readable = SYSTEM + [release, os.path.dirname(os.path.dirname(node))]
    jail = lambda: confine(readable, [scratch, "/dev/null"], o.port)

    def run(args, **kw):
        return subprocess.run([node, *args], cwd=api, env=env, preexec_fn=jail, capture_output=True, text=True, timeout=180, **kw)

    try:
        for d in ("home", "tmp", f"plane/{workspace}/backups"):
            os.makedirs(os.path.join(scratch, d), mode=0o700)

        print("== sandbox")
        sentinel = os.path.join(tempfile.gettempdir(), f"restore-drill-sentinel-{os.getpid()}")
        probe = """const fs=require('fs'),net=require('net');const t=f=>{try{f();return 'ALLOWED'}catch(e){return e.code||String(e)}};
          const r={readLive:t(()=>fs.readdirSync(process.argv[1])),writeOut:t(()=>fs.writeFileSync(process.argv[2],'x')),writeRelease:t(()=>fs.writeFileSync(process.argv[3]+'/.drill-probe','x')),
          signal:t(()=>process.kill(+process.argv[4],0)),writeIn:t(()=>fs.writeFileSync(process.env.TMPDIR+'/x','x'))};
          const c=net.connect(+process.argv[5],'127.0.0.1');c.on('connect',()=>{r.connect='ALLOWED';done()});c.on('error',e=>{r.connect=e.code;done()});function done(){console.log(JSON.stringify(r));process.exit(0)}"""
        with socket.socket() as listener:              # a real listener, so a refusal is the sandbox's
            listener.bind(("127.0.0.1", 0)); listener.listen()
            try:
                p = run(["-e", probe, home, sentinel, release, str(os.getpid()), str(listener.getsockname()[1])])
            except (subprocess.SubprocessError, OSError) as err:
                raise Blocked(f"the sandbox could not be applied ({err})")
        if p.returncode != 0:
            raise Blocked("sandbox probe failed: " + p.stderr[-400:])
        got = json.loads(p.stdout)
        denied = {k: got[k] in ("EACCES", "EPERM") for k in ("readLive", "writeOut", "writeRelease", "signal", "connect")}
        if not all(denied.values()) or got["writeIn"] != "ALLOWED":
            for f in (sentinel, os.path.join(release, ".drill-probe")):
                if os.path.exists(f): os.unlink(f)
            raise Blocked(f"the sandbox does not hold: {got}")
        print("PASS  the scratch plane cannot read the live home, write outside, connect anywhere or signal other processes")

        print("== backup")
        manifest_path = source[:-3] + ".json"
        copy = os.path.join(plane, "backups", os.path.basename(source))
        shutil.copyfile(source, copy); shutil.copyfile(manifest_path, copy[:-3] + ".json")
        manifest = json.load(open(manifest_path))
        age = (time.time() - time.mktime(time.strptime(manifest["takenAt"][:19], "%Y-%m-%dT%H:%M:%S")) + time.timezone) / 3600
        print(f"INFO  {manifest['name']}  {manifest['bytes']} bytes  {age:.1f} h old  last migration {manifest['lastMigration']}")
        print(f"INFO  sha256 {manifest['sha256']}")
        check(sha256(copy) == manifest["sha256"], "the copy matches the sha256 in its manifest")
        check(age < 26, "the backup is less than 26 hours old")
        original = table_counts(copy, immutable=True)
        print("INFO  rows in the backup: " + ", ".join(f"{t} {original.get(t, 'absent')}" for t in ("tasks", "events", "runs", "execution_results", "approvals", "checkpoints")) + f"; {len(original)} tables, {sum(original.values())} rows")

        print("== restore")
        with open(os.path.join(plane, "config.yaml"), "w") as f:
            f.write(f"workspace: {workspace}\napi:\n  host: 127.0.0.1\n  port: {o.port}\nassistants: {{}}\nrepoAllowlist: []\n")
        r = run(["--import", "tsx", "src/bin/autopilot-backup.ts", "restore", "--from", "latest"])
        if not check(r.returncode == 0 and os.path.exists(os.path.join(plane, "restored_at.json")), "the backup CLI restored the copy and wrote its marker"):
            print(r.stderr[-600:]); return
        check(sha256(db) == manifest["sha256"], "the restored database is byte-identical to the backup")

        print("== boot")
        operate, control = "aop_FAKE-drill-operate-not-real", "aow_FAKE-drill-workspace-not-real"
        for secret, extra in ((operate, []), (control, ["--workspace"])):
            r = run(["--import", "tsx", "src/bin/rotate-operate-secret.ts", *extra, "--hash", "sha256:" + hashlib.sha256(secret.encode()).hexdigest()])
            if r.returncode: check(False, "throwaway secret stored: " + r.stderr[-300:]); return
        log_path = os.path.join(scratch, "plane.log")
        boot_at = time.time()
        with open(log_path, "w") as log:
            server = subprocess.Popen([node, "--import", "tsx", "src/index.ts"], cwd=api, env=env, preexec_fn=jail, stdout=log, stderr=log)
        base, opener = f"http://127.0.0.1:{o.port}", urllib.request.build_opener(urllib.request.ProxyHandler({}))

        def http(path, token=None, body=None):
            req = urllib.request.Request(base + path, method="POST" if body is not None else "GET", data=None if body is None else json.dumps(body).encode(),
                                         headers={**({"authorization": f"Bearer {token}"} if token else {}), **({"content-type": "application/json"} if body is not None else {})})
            try:
                with opener.open(req, timeout=30) as res: status, raw = res.status, res.read()
            except urllib.error.HTTPError as e: status, raw = e.code, e.read()
            try: return status, json.loads(raw)
            except ValueError: return status, None

        up = False
        while time.time() - boot_at < 180 and server.poll() is None:
            try: http("/api/health"); up = True; break
            except OSError: time.sleep(0.5)
        log_text = lambda: open(log_path, errors="replace").read()
        if not check(up, "the restored plane answers" + (f" after {time.time() - boot_at:.0f} s" if up else "")):
            print("\n".join(re.sub(r'"(goal|text|msg)":"[^"]*"', r'"\1":"…"', l)[:300] for l in log_text().splitlines()[-15:])); return

        print("== what the restored plane serves")
        token = json.load(open(os.path.join(plane, "api-credential.json")))["secrets"][0]["secret"]
        check(http("/api/tasks")[0] == 401, "a request without a credential gets 401")
        s, tasks = http("/api/tasks", token)
        check(s == 200 and isinstance(tasks, list) and len(tasks) > 0, f"task list: {len(tasks) if isinstance(tasks, list) else s} tasks")
        ids = {t["id"] for t in tasks} if isinstance(tasks, list) else set()
        con = sqlite3.connect(f"file:{copy}?mode=ro&immutable=1", uri=True)
        stored = {r[0] for r in con.execute("SELECT id FROM tasks")}
        busiest = [r[0] for r in con.execute("SELECT r.task_id FROM events e JOIN runs r ON r.id = e.run_id GROUP BY r.task_id ORDER BY count(*) DESC LIMIT 5")]
        con.close()
        check(ids <= stored and (ids == stored or len(ids) > 0), f"every listed task is in the backup ({len(ids)} listed of {len(stored)} stored)")
        ok = all(http(f"/api/tasks/{i}", token)[0] == 200 for i in ids)
        check(ok, f"the details of all {len(ids)} listed tasks open")
        if busiest:
            check(all(s == 200 and rows for s, rows in (http(f"/api/tasks/{i}/events", token) for i in busiest)), f"the event history of the {len(busiest)} longest tasks opens")
        s, conv = http("/api/conversations", token)
        n = len((conv or {}).get("conversations", []))
        check(s == 200, f"chat conversations open (first page: {n})")
        s, ap_ = http("/api/autopilot", token)
        check(s == 200 and '"stopped"' in json.dumps(ap_) and "restored" in json.dumps(ap_), "Autopilot is stopped because of the restore")
        for _ in range(60):
            s, rs = http("/api/autopilot/restore", token)
            if rs and rs.get("reportComplete") is not None: break
            time.sleep(0.5)
        check(s == 200 and rs.get("pending") is True and rs.get("startBlockedBy", {}).get("setting") == "restore.report", f"a start is refused until the restore report is read (report complete: {rs.get('reportComplete')})")
        s, rep = http("/api/autopilot/restore/report", operate)
        check(s == 200 and rep["report"]["complete"], f"the restore report opens with the operator secret, {len(rep['report']['problems']) if s == 200 else '?'} problems")
        s, adm = http("/api/admission", token)
        phase = (adm or {}).get("phase")
        check(s == 200 and phase in ("closing", "closed"), f"new work is held after the restore (workspace {phase})")
        s, _ = http("/api/tasks", token, {"goal": "restore drill, refused"})
        check(s == 409, f"a new task is refused while held (HTTP {s})")

        print("== data after the boot")
        after = table_counts(db)
        changed = {t: (original.get(t, 0), n) for t, n in after.items() if original.get(t, 0) != n}
        lost = {t: v for t, v in changed.items() if v[1] < v[0]} | {t: (n, "gone") for t, n in original.items() if t not in after}
        check(not lost, f"no table lost a row{': ' + str(lost) if lost else ''}")
        print("INFO  rows the boot added: " + (", ".join(f"{t} {a}->{b}" for t, (a, b) in sorted(changed.items())) or "none"))
        same = "SELECT id, goal, repo_path, created_at FROM tasks ORDER BY id"
        check(digest(copy, same, True) == digest(db, same), "every task's id, text, repository and time are unchanged")
        shipped = sorted(n for n in os.listdir(os.path.join(api, "src/db/migrations")) if n.endswith(".sql"))
        con = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
        applied = {r[0] for r in con.execute("SELECT name FROM schema_migrations")}
        integrity, fk = con.execute("PRAGMA integrity_check").fetchone()[0], len(con.execute("PRAGMA foreign_key_check").fetchall()); con.close()
        fk_before = sqlite3.connect(f"file:{copy}?mode=ro&immutable=1", uri=True).execute("PRAGMA foreign_key_check").fetchall()
        check(applied == set(shipped), f"all {len(shipped)} migrations of this release are in")
        check(integrity == "ok" and fk <= len(fk_before), f"SQLite integrity {integrity}, {fk} broken references ({len(fk_before)} in the backup)")

        print("== back to work")
        position = lambda a: {k: (a or {}).get(k) for k in ("workspace", "epoch", "generation", "phase", "prior")}
        if phase == "closing":                         # a backup of an open workspace: settle it first, as `workspace wait` does
            s, ans = http("/api/admission/settle", control, {"operation": "settle-restore-drill", "reason": "restore-drill", "expected": position(adm)})
            left = sorted(x["kind"] + ":" + x["state"] for x in ((ans or {}).get("status") or adm).get("outstanding", []))
            check(s == 200, f"the restored workspace settles to closed (HTTP {s}" + (f", still counted as running: {left}" if left else "") + ")")
            adm = http("/api/admission", token)[1]
        expected = position(adm)
        s, ans = http("/api/admission/reopen", control, {"operation": "reopen-restore-drill", "reason": "restore-drill", "expected": expected})
        check(s == 200, f"the operator can reopen the restored workspace (HTTP {s})")
        s, made = http("/api/tasks", token, {"goal": "restore drill, accepted"})
        check(s == 201, f"the restored plane accepts and stores a new task (HTTP {s})")

        print("== shutdown")
        server.send_signal(signal.SIGTERM)
        try: code = server.wait(30)
        except subprocess.TimeoutExpired: code = "no exit in 30 s"
        check(code == 0, f"the scratch plane stopped cleanly (exit {code})")
        bad = [l for l in log_text().splitlines() if re.search(r'"level":(50|60)|^(Error|TypeError|SyntaxError)|Unhandled|ERR_', l)]
        check(not bad, f"{len(bad)} error lines in its log")
        for l in bad[:5]:
            print("INFO  " + re.sub(r'"(goal|text)":"[^"]*"', r'"\1":"…"', l)[:300])
    finally:
        if server and server.poll() is None:
            server.kill(); server.wait()
        shutil.rmtree(scratch, ignore_errors=True)
        print("== clean up and the live plane")
        check(not os.path.exists(scratch), "the scratch directory is deleted")
        now = live_state(home, o.unit)
        for k in before:
            check(before[k] == now[k], f"live {k} unchanged" + (f" ({now[k].replace(chr(10), ', ')})" if k == "service" else ""))
        print(f"INFO  {time.time() - started:.0f} s in all")


try:
    main()
except Blocked as err:
    print(f"DRILL: BLOCKED ({err})"); sys.exit(2)
except Exception as err:
    print(f"DRILL: FAIL ({type(err).__name__}: {str(err)[:300]})"); sys.exit(1)
print("DRILL: " + ("FAIL\n  " + "\n  ".join(failures) if failures else "PASS")); sys.exit(1 if failures else 0)
