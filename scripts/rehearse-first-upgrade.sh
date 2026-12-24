#!/usr/bin/env bash
# Rehearses docs/autopilot/first-upgrade-procedure.md with setup/aos-hold and the real builds.
#
# DISPOSABLE HOST ONLY. It creates users, writes under /etc and /var/lib and stops services. It
# refuses to run where a plane is installed. .github/workflows/first-upgrade-rehearsal.yml runs it on
# a throwaway VM; any throwaway systemd host works. No provider, no credential of anybody, no GitHub.
#
#   sudo NODE_DIR=/path/to/node/bin rehearse-first-upgrade.sh prepare REPO PREV NEXT ROLLBACK [RUNNING]
#   sudo rehearse-first-upgrade.sh before-restart
#   (reboot the host, or restart the plane user's manager)
#   sudo rehearse-first-upgrade.sh after-restart && sudo rehearse-first-upgrade.sh restore
#   sudo rehearse-first-upgrade.sh guarded     (a later upgrade: the running plane enforces admission)
#
# ROLLBACK is a build without admission. RUNNING is the release on the box now, and its own rollback: the
# guarded stage upgrades from exactly that build to exactly NEXT. Without it, both are copies of NEXT.
set -euo pipefail
B=/opt/aos-rehearsal
U=aosplane
A=aosagent
UNIT=agent-plane-operator.service
HOLD=$B/aos-hold
[ "$(id -u)" = 0 ] || { echo "run as root"; exit 2; }
[ ! -e /usr/local/lib/aos ] && [ ! -e /home/ubuntu/.agent-plane ] || { echo "REFUSED: this looks like a real plane host"; exit 2; }

n=0
pass() { n=$((n+1)); echo "ok $n - $*"; }
die() { echo "NOT OK - $*"; exit 1; }
as() { ( cd / && exec setpriv --reuid "$1" --regid "$1" --init-groups env -i HOME="/home/$1" USER="$1" LANG=C.UTF-8 \
  PATH="$RUNPATH" XDG_RUNTIME_DIR="/run/user/$(id -u "$1")" "${@:2}" ); }
sc() { as "$U" systemctl --user "$@"; }
# expect CODE "text in the output" -- command
expect() {
  local want=$1 text=$2 out code=0; shift 3
  out=$("$@" 2>&1) || code=$?
  printf '%s\n' "$out" > $B/last; printf '%s\n' "$out" | sed 's/^/    | /'
  [ "$code" = "$want" ] || die "exit $code, expected $want: $*"
  grep -qF -- "$text" <<<"$out" || die "missing \"$text\": $*"
}
opts() { echo --user $U --agent-user $A --workspace personal --checkout "$OPDIR"; }
wait_up() { for _ in $(seq 120); do [ "$(curl -s -o /dev/null -w '%{http_code}' localhost:4176/api/health || true)" = 401 ] && return; sleep 1; done; sc status $UNIT --no-pager || true; die "the plane did not come up"; }
api() { as $U bash -c 'node -e "
const s=JSON.parse(require(\"fs\").readFileSync(process.env.HOME+\"/.agent-plane/personal/api-credential.json\",\"utf8\")).secrets[0].secret;
fetch(\"http://127.0.0.1:4176\"+process.argv[2],{method:process.argv[1],headers:{authorization:\"Bearer \"+s,\"content-type\":\"application/json\"},...(process.argv[3]?{body:process.argv[3]}:{})}).then(async r=>{console.log(r.status+\" \"+await r.text())})" "$@"' _ "$@"; }
sql() { as $U python3 -c 'import sqlite3,sys,os
c=sqlite3.connect(os.environ["HOME"]+"/.agent-plane/personal/agent-plane.db",timeout=10)
print(*[ "|".join(map(str,r)) for r in c.execute(sys.argv[1])],sep="\n"); c.commit()' "$1"; }
# The operator's admission commands. The secret is made on this throwaway host and never printed.
ws() { as $U env AOS_WORKSPACE_SECRET="$(cat $B/workspace-secret 2>/dev/null)" bash -c 'cd "$1/apps/api" && shift && exec node --import tsx src/bin/workspace.ts "$@"' _ "$OPDIR" "$@"; }
admission() { ws status | sed -n 's/^personal: \([a-z]*\), position \([^,]*\),.*/\1 \2/p'; }
reopen() { expect 0 "New work is accepted" -- ws reopen --seen "$(admission | cut -d' ' -f2)" --reason rehearsal; }
# A guarded plane without a state serves diagnostics only. This is the owner's one-time set-up, on the running unit.
set_up_admission() {
  case $(api GET /api/admission) in 404*) echo "    | this build does not enforce admission"; return;; esac
  sc stop $UNIT
  as $U bash -c 'cd "$1/apps/api" && node --import tsx src/bin/rotate-operate-secret.ts --workspace' _ "$OPDIR" | tail -1 > $B/workspace-secret; chmod 600 $B/workspace-secret
  expect 0 "personal: closed" -- ws initialize --reason first-setup
  sc start $UNIT; wait_up; reopen
}
creates() { case $(api POST /api/tasks "{\"goal\":\"$1\"}") in 201*) ;; *) die "a task is not accepted: $1";; esac; }
use() { as $U git -C "$OPDIR" checkout -q --detach "$1"; as $U bash -c "cd '$OPDIR' && pnpm install --frozen-lockfile --offline --silent"; }

prepare() {
  local repo=$1; PREV=$2 NEXT=$3 ROLLBACK=$4 RUNNING=${5:-}
  mkdir -p $B; chmod 755 $B
  export GIT_CONFIG_GLOBAL=$B/gitconfig
  git config --global safe.directory '*'  # root reads a checkout that somebody else owns
  EXPECT=$(git -C "$repo" diff --name-only --diff-filter=A "$PREV" "$NEXT" -- apps/api/src/db/migrations | xargs -rn1 basename | paste -sd,)
  RUNPATH=$B/pnpm/node_modules/.bin:$NODE_DIR:/usr/local/bin:/usr/bin:/bin
  OPDIR=/home/$U/operator
  printf 'PREV=%s\nNEXT=%s\nROLLBACK=%s\nRUNPATH=%s\nOPDIR=%s\nEXPECT=%s\nRUNNING=%s\n' "$PREV" "$NEXT" "$ROLLBACK" "$RUNPATH" "$OPDIR" "$EXPECT" "$RUNNING" > $B/env
  for u in $U $A; do id $u >/dev/null 2>&1 || useradd -m -U -s /bin/bash $u; done
  loginctl enable-linger $U
  # The pinned pnpm, so that no build switches versions by itself.
  PATH=$NODE_DIR:$PATH npm install --silent --no-audit --no-fund --prefix $B/pnpm \
    "$(sed -n 's/.*"packageManager": "\(pnpm@[0-9.]*\).*/\1/p' "$repo/package.json")"
  git clone -q --bare "$repo" $B/repo.git
  for s in "$PREV" "$NEXT" "$ROLLBACK" $RUNNING; do git -C "$repo" push -q $B/repo.git "$s:refs/heads/r-${s:0:12}" 2>/dev/null || git -C $B/repo.git cat-file -e "$s^{commit}"; done
  chown -R $U:$U $B/repo.git
  for pair in "$OPDIR $PREV" "/home/$U/next $NEXT" "/home/$U/rollback $ROLLBACK" ${RUNNING:+"/home/$U/running $RUNNING"}; do
    set -- $pair
    as $U git clone -q $B/repo.git "$1"; as $U git -C "$1" checkout -q --detach "$2"
    as $U env HTTPS_PROXY="${HTTPS_PROXY:-}" NODE_EXTRA_CA_CERTS="${NODE_EXTRA_CA_CERTS:-}" bash -c "cd '$1' && pnpm install --frozen-lockfile --silent"
    echo "built $1 at $2"
  done
  install -m 755 "$repo/setup/aos-hold" $HOLD
  # The unit as the reference host has it: started through pnpm, restarted on failure, enabled.
  install -d -o $U -g $U /home/$U/.config /home/$U/.config/systemd /home/$U/.config/systemd/user
  cat > /home/$U/.config/systemd/user/$UNIT <<UNIT
[Service]
WorkingDirectory=$OPDIR
Environment=PATH=$RUNPATH LANG=C.UTF-8 AGENT_PLANE_PROVIDER_SCOPES=off
ExecStart=/usr/bin/env pnpm --filter @agent-plane/api start
Restart=on-failure
RestartSec=5
[Install]
WantedBy=default.target
UNIT
  chown $U:$U /home/$U/.config/systemd/user/$UNIT
  sc daemon-reload; sc enable -q --now $UNIT; wait_up
  pass "the previous release runs as an enabled user unit with Restart=on-failure"
}

# A writer that waits for the hold to begin, then races it. $1: extra Python run after the write.
racer() { as $U python3 -c '
import os,sqlite3,time
db=os.environ["HOME"]+"/.agent-plane/personal/agent-plane.db"
while not os.path.exists("/etc/systemd/user/'$UNIT'.d/90-aos-hold.conf"): time.sleep(0.005)
c=sqlite3.connect(db,timeout=10)
c.execute("INSERT INTO task_decisions (task_id,text,made_by,at) SELECT id,\"late\",\"racer\",\"2026-01-01\" FROM tasks LIMIT 1"); c.commit()
'"$1"; }

before_restart() {
  local out
  out=$(api POST /api/tasks '{"goal":"unstarted rehearsal task"}'); case $out in 201*) ;; *) die "create: $out";; esac
  sql "SELECT id FROM tasks ORDER BY id" > $B/tasks
  echo "== refusals that change nothing"
  expect 0 "no blocker now" -- $HOLD inspect $(opts)
  pass "inspect passes on an idle plane and lists the unstarted task"
  sql "INSERT INTO schedules (schedule_id,kind,intent_json,cron,timezone,enabled,overlap,catch_up_window_minutes,created_at,updated_at) SELECT 'sch_rehearsal','user','{}','0 0 1 1 *','UTC',1,'skip',0,'2026-01-01','2026-01-01'"
  expect 1 "unfinished schedule: sch_rehearsal" -- $HOLD take $(opts) --authorize-stop
  sql "DELETE FROM schedules WHERE schedule_id='sch_rehearsal'"
  expect 1 "needs --authorize-stop" -- $HOLD take $(opts)
  [ "$(sc is-active $UNIT)" = active ] && [ ! -e /etc/systemd/user/$UNIT.d/90-aos-hold.conf ] || die "a refusal changed the host"
  pass "unfinished work or missing authority refuses the stop, and the plane keeps running"
  as $U bash -c 'exec 9<"$HOME/.agent-plane/personal/agent-plane.db"; exec sleep 300' & sleep 1
  expect 1 "inside the plane home: sleep" -- $HOLD inspect $(opts)
  pkill -u $U -x sleep; wait || true
  pass "an independent process holding the database blocks"

  echo "== a writer that races the stop and survives it"
  racer 'time.sleep(300)' & sleep 1
  expect 1 "inside the plane home: python3" -- $HOLD take $(opts) --authorize-stop
  pass "a surviving connection opened after the inspection is found; the plane stays stopped and held"
  pkill -u $U -x python3; wait || true
  expect 1 "changed between the inspection and the stop: task_decisions: 0 -> 1 rows" -- $HOLD take $(opts) --authorize-stop
  pass "its late commit is named and still blocks after it is gone"
  expect 1 "needs phase held" -- $HOLD boot --checkout /home/$U/next --sha "$NEXT"
  expect 0 "released. Nothing was started" -- $HOLD abort --authorize-release
  sc start $UNIT; wait_up
  pass "abort gives back the untouched release"
  sql "DELETE FROM task_decisions"

  echo "== the tool is killed in the middle of taking the hold"
  $HOLD take $(opts) --authorize-stop > $B/killed.log 2>&1 & local pid=$!
  while [ ! -e /etc/systemd/user/$UNIT.d/90-aos-hold.conf ]; do :; done; kill -9 $pid; wait $pid || true
  expect 0 "held. Baseline" -- $HOLD take $(opts) --authorize-stop
  pass "take completes after kill -9"

  echo "== challenges"
  as $U bash -c 'cat "$HOME/.agent-plane/personal/agent-plane.db"' >/dev/null 2>&1 && die "the plane user read the database"
  sc start $UNIT && die "the unit started"
  as $U bash -c "cd '$OPDIR/apps/api' && timeout 60 node_modules/.bin/tsx src/index.ts" > $B/manual.log 2>&1 && die "a plane started by hand ran"
  grep -q "EACCES" $B/manual.log || { cat $B/manual.log; die "a plane started by hand failed for another reason"; }
  as $U bash -c "cd '$OPDIR' && pnpm --filter @agent-plane/api backup" >/dev/null 2>&1 && die "the backup job got in"
  pass "the unit, a plane started by hand, the backup job and a plain read are all refused"
  expect 1 "has not passed a held boot" -- $HOLD release --to "$NEXT" --rollback "$ROLLBACK" --authorize-release
  pass "no release before both builds are proven"
}

after_restart() {
  sleep 8
  [ "$(sc is-active $UNIT || true)" != active ] || die "the plane came back by itself"
  curl -s -o /dev/null localhost:4176 && die "something listens on 4176"
  expect 0 "already held; control proven again" -- $HOLD take $(opts) --authorize-stop
  pass "the hold survives the restart: the enabled unit stays down and nobody got in"

  echo "== backup and held boots"
  expect 0 "control is unbroken" -- $HOLD run -- node --import tsx src/bin/autopilot-backup.ts
  pass "a backup is taken inside the hold"
  expect 1 "is at $PREV, expected $NEXT" -- $HOLD boot --checkout "$OPDIR" --sha "$NEXT"
  as $U git clone -q /home/$U/next /home/$U/broken
  as $U bash -c "cd ~/broken && printf 'throw new Error(\"broken build\");\n' > apps/api/src/plane-lock.ts && git -c user.name=r -c user.email=r@example.invalid commit -qam broken && pnpm install --frozen-lockfile --offline --silent"
  expect 1 "did not come up held" -- $HOLD boot --checkout /home/$U/broken --sha "$(as $U git -C /home/$U/broken rev-parse HEAD)"
  expect 0 "phase held" -- $HOLD status
  pass "a failed start leaves the hold in place"
  expect 0 "boots held on this data" -- $HOLD boot --checkout /home/$U/next --sha "$NEXT" --expect-migrations "$EXPECT"
  expect 0 "boots held on this data" -- $HOLD boot --checkout /home/$U/rollback --sha "$ROLLBACK"
  pass "the new release and the rollback build both boot held on the migrated data and change no work"
  as $U git clone -q /home/$U/next /home/$U/dirty
  as $U bash -c "cd ~/dirty && printf '%s\n' 'process.prependListener(\"SIGTERM\", () => process.exit(3));' >> apps/api/src/index.ts && git -c user.name=r -c user.email=r@example.invalid commit -qam dirty && pnpm install --frozen-lockfile --offline --silent"
  expect 1 "it exited 3 on SIGTERM" -- $HOLD boot --checkout /home/$U/dirty --sha "$(as $U git -C /home/$U/dirty rev-parse HEAD)" --dwell 5
  pass "a build that does not shut down cleanly is still refused"
  expect 1 "the data changed under the hold" -- $HOLD abort --authorize-release
  pass "abort is refused once a migration has run"

  echo "== release"
  expect 1 "expected $NEXT" -- $HOLD release --to "$NEXT" --rollback "$ROLLBACK" --authorize-release
  use "$NEXT"
  expect 0 "released. Nothing was started" -- $HOLD release --to "$NEXT" --rollback "$ROLLBACK" --authorize-release
  sc start $UNIT; wait_up
  [ "$(stat -c '%U:%G' /home/$U/.agent-plane)" = "$U:$U" ] || die "ownership was not restored"
  diff <(sql "SELECT id FROM tasks ORDER BY id") $B/tasks || die "the tasks differ"
  [ "$(sql "SELECT count(*) FROM workspace_admission")" = 0 ] || die "admission was initialized"
  set_up_admission
  creates "created on the new release"
  sql "SELECT id FROM tasks ORDER BY id" > $B/tasks
  pass "the new release serves the same tasks and accepts work"

  echo "== rollback without a restore"  # both builds already had a full dwell above
  expect 0 "held. Baseline" -- $HOLD take $(opts) --authorize-stop
  expect 0 "boots held on this data" -- $HOLD boot --checkout /home/$U/rollback --sha "$ROLLBACK" --dwell 5
  use "$ROLLBACK"
  expect 0 "released. Nothing was started" -- $HOLD release --to "$ROLLBACK" --rollback "$ROLLBACK" --authorize-release
  sc start $UNIT; wait_up
  diff <(sql "SELECT id FROM tasks ORDER BY id") $B/tasks || die "the rollback lost a task"
  creates "created after the rollback"
  pass "the rollback build runs on the migrated database and keeps the work written after the upgrade"

}

restore() {
  echo "== rollback with a restore that is interrupted"
  expect 0 "held" -- $HOLD take $(opts) --authorize-stop
  # A build that ignores the hold: it writes work and connects to an address that is not loopback.
  local ip; ip=$(hostname -I | awk '{print $1}')
  rm -rf /home/$U/bad; as $U git clone -q /home/$U/rollback /home/$U/bad
  as $U bash -c "cd ~/bad && printf '%s\n' 'import net from \"node:net\"; import { openDb as openIt } from \"./db/index.js\"; const own = openIt(process.env.AGENT_PLANE_HOME + \"/personal/agent-plane.db\"); own.exec(\"INSERT INTO task_decisions (task_id,text,made_by,at) SELECT id,1,1,1 FROM tasks LIMIT 1\");' \
    'net.createServer().listen(4199, \"$ip\", () => net.connect(4199, \"$ip\"));' >> apps/api/src/index.ts && git -c user.name=r -c user.email=r@example.invalid commit -qam bad && pnpm install --frozen-lockfile --offline --silent"
  local bad; bad=$(as $U git -C /home/$U/bad rev-parse HEAD)
  expect 1 "held boot changed work: task_decisions: 0 -> 1 rows" -- $HOLD boot --checkout /home/$U/bad --sha "$bad" --dwell 5
  grep -q "it connected to $ip" $B/last || die "the outbound connection was not seen"
  expect 1 "not what was last verified" -- $HOLD boot --checkout /home/$U/rollback --sha "$ROLLBACK" --dwell 5
  pass "a build that writes work or connects out under the hold is refused, and nothing goes on until the data is restored"
  local restore="node --import tsx src/bin/autopilot-backup.ts restore --from latest"
  # The restore writes its marker first. Kill it right there, before the database is in place.
  expect 1 "the command exited" -- $HOLD run --replaces-db -- node --import tsx -e '
    const fs=require("node:fs"),r=fs.renameSync;fs.renameSync=(a,b)=>{r(a,b);if(String(b).includes("pre-restore"))process.kill(process.pid,"SIGKILL")};
    require("node:module").syncBuiltinESMExports();process.argv.splice(1,0,"x");process.argv.push("restore","--from","latest");import("./src/bin/autopilot-backup.ts")'
  expect 1 "replacement did not finish" -- $HOLD boot --checkout /home/$U/rollback --sha "$ROLLBACK" --dwell 5
  expect 1 "replacement did not finish" -- $HOLD release --to "$ROLLBACK" --rollback "$ROLLBACK" --authorize-release
  pass "an interrupted restore can be neither booted nor released"
  expect 0 "control is unbroken" -- $HOLD run --replaces-db -- $restore
  expect 0 "boots held on this data" -- $HOLD boot --checkout /home/$U/rollback --sha "$ROLLBACK" --dwell 5
  expect 0 "released. Nothing was started" -- $HOLD release --to "$ROLLBACK" --rollback "$ROLLBACK" --authorize-release
  sc start $UNIT; wait_up
  [ "$(sql "SELECT count(*) FROM schema_migrations WHERE name LIKE '069%'")" = 0 ] || die "the restore did not take effect"
  pass "the restore is finished, boots held and is released on purpose"
  sc stop $UNIT
}

# Every upgrade after the first: the plane that is stopped enforces admission, and so does its replacement.
guarded() {
  local bad kept position restore="node --import tsx src/bin/autopilot-backup.ts restore --from latest"
  echo "== a running release that enforces admission"
  if [ -n "$RUNNING" ]; then
    grep -q "guarded: true" /home/$U/running/apps/api/src/index.ts || die "the running release does not enforce admission"
    as $U git clone -q /home/$U/next /home/$U/candidate; as $U git -C /home/$U/candidate checkout -q --detach "$NEXT"
    as $U bash -c 'cd ~/candidate && pnpm install --frozen-lockfile --offline --silent'
  else
    as $U git clone -q /home/$U/next /home/$U/running
    as $U bash -c 'cd ~/running && export GIT_AUTHOR_NAME=r GIT_COMMITTER_NAME=r GIT_AUTHOR_EMAIL=r@example.invalid GIT_COMMITTER_EMAIL=r@example.invalid
      sed -i "s/guarded: false/guarded: true/" apps/api/src/index.ts && grep -q "guarded: true" apps/api/src/index.ts && git commit -q --allow-empty -am running && pnpm install --frozen-lockfile --offline --silent
      git clone -q ~/running ~/candidate && cd ~/candidate && git commit -q --allow-empty -m candidate && pnpm install --frozen-lockfile --offline --silent'
  fi
  local run cand; run=$(as $U git -C /home/$U/running rev-parse HEAD); cand=$(as $U git -C /home/$U/candidate rev-parse HEAD)
  as $U git -C "$OPDIR" fetch -q /home/$U/candidate HEAD
  # What this upgrade adds to the data. A held boot of the candidate must apply exactly these, or none again.
  local new; new=$(as $U git -C /home/$U/candidate ls-tree --name-only HEAD apps/api/src/db/migrations/ | xargs -n1 basename | sort > $B/m-next
    ls /home/$U/running/apps/api/src/db/migrations | sort | comm -13 - $B/m-next | paste -sd,)
  echo "    | $run -> $cand, new migrations: ${new:-none}"
  use "$run"; sc start $UNIT; wait_up; set_up_admission; creates "created under admission"
  kept="--except restore:$(sql "SELECT id FROM autopilot_restores WHERE cleared_at IS NULL")"
  pass "an earlier restore does not stop the set-up, and the workspace is open"

  echo "== upgrade while the workspace is closed"
  expect 0 "personal: closed" -- ws close --minutes 1 --reason upgrade
  position=$(admission)
  case $(api POST /api/tasks '{"goal":"too late"}') in 409*) ;; *) die "a closed workspace took a task";; esac
  expect 0 "held. Baseline" -- $HOLD take $(opts) $kept --authorize-stop
  expect 0 "control is unbroken" -- $HOLD run -- node --import tsx src/bin/autopilot-backup.ts
  expect 0 "boots held on this data" -- $HOLD boot --checkout /home/$U/candidate --sha "$cand" --dwell 5 --expect-migrations "$new"
  expect 0 "boots held on this data" -- $HOLD boot --checkout "$OPDIR" --sha "$run" --dwell 5
  use "$cand"
  expect 0 "released. Nothing was started" -- $HOLD release --to "$cand" --rollback "$run" --authorize-release
  sc start $UNIT; wait_up
  [ "$(admission)" = "$position" ] || die "the upgrade moved admission: $position -> $(admission)"
  case $(api POST /api/tasks '{"goal":"still too early"}') in 409*) ;; *) die "the new release reopened by itself";; esac
  reopen; creates "created after the reopen"
  pass "the workspace stays closed through the upgrade, with the running release as the rollback, until the owner reopens it"

  echo "== restore under the hold"
  expect 0 "held. Baseline" -- $HOLD take $(opts) $kept --authorize-stop
  expect 0 "control is unbroken" -- $HOLD run --replaces-db -- $restore
  # A build that reopens the workspace by itself while it is held.
  as $U git clone -q /home/$U/candidate /home/$U/reopens
  as $U bash -c "cd ~/reopens && printf '%s\n' 'import { openDb } from \"./db/index.js\"; import { readAdmission, recordAdmission } from \"./db/workspace-admission.js\";' \
    'const own = openDb(process.env.AGENT_PLANE_HOME + \"/personal/agent-plane.db\"); recordAdmission(own, { workspace: \"personal\", operation: \"op-by-itself\", actor: \"plane\", reason: \"by-itself\", action: \"reopen\", expected: readAdmission(own, \"personal\") });' >> apps/api/src/index.ts && git -c user.name=r -c user.email=r@example.invalid commit -qam reopens && pnpm install --frozen-lockfile --offline --silent"
  bad=$(as $U git -C /home/$U/reopens rev-parse HEAD)
  expect 1 "held boot changed work: admission_audit" -- $HOLD boot --checkout /home/$U/reopens --sha "$bad" --dwell 5 --expect-migrations "$new"
  expect 1 "not what was last verified" -- $HOLD boot --checkout /home/$U/candidate --sha "$cand" --dwell 5 --expect-migrations "$new"
  pass "a build that moves admission by itself is refused, and trying again does not make its change the new baseline"
  expect 0 "control is unbroken" -- $HOLD run --replaces-db -- $restore
  expect 0 "the workspace is closed until you reopen it" -- $HOLD boot --checkout /home/$U/candidate --sha "$cand" --dwell 5 --expect-migrations "$new"
  expect 0 "boots held on this data" -- $HOLD boot --checkout /home/$U/running --sha "$run" --dwell 5
  expect 0 "released. Nothing was started" -- $HOLD release --to "$cand" --rollback "$run" --authorize-release
  sc start $UNIT; wait_up
  case $(admission) in "closed "*) ;; *) die "a restored workspace came back $(admission)";; esac
  [ "$(admission)" != "$position" ] || die "the restore kept its old position"
  reopen; creates "created after the restore"
  pass "a restored database is held in a new epoch, the held boot accepts exactly that, and the owner reopens it"

  echo "== a build without admission records the restore first"
  kept="$kept $(sql "SELECT '--except restore:' || id FROM autopilot_restores WHERE cleared_at IS NULL" | tr '\n' ' ')"
  expect 0 "held. Baseline" -- $HOLD take $(opts) $kept --authorize-stop
  expect 0 "control is unbroken" -- $HOLD run --replaces-db -- $restore
  expect 0 "boots held on this data" -- $HOLD boot --checkout /home/$U/rollback --sha "$ROLLBACK" --dwell 5
  expect 0 "the workspace is closed until you reopen it" -- $HOLD boot --checkout /home/$U/candidate --sha "$cand" --dwell 5 --expect-migrations "$new"
  expect 0 "released. Nothing was started" -- $HOLD release --to "$cand" --rollback "$ROLLBACK" --authorize-release
  sc start $UNIT; wait_up; reopen; creates "created after the second restore"
  pass "the order of the two held boots does not matter after a restore"
  sc stop $UNIT
}

stage=${1:-}
case $stage in
  prepare) shift; [ $# = 4 ] || [ $# = 5 ] || { echo "prepare REPO PREV NEXT ROLLBACK [RUNNING]"; exit 2; }; prepare "$@" ;;
  before-restart|after-restart|restore|guarded) . $B/env; "${stage//-/_}" ;;
  *) sed -n '2,16p' "$0"; exit 2 ;;
esac
echo "REHEARSAL $stage: PASS ($n checks)"
