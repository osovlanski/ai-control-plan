/**
 * P0-7 remainder (docs/autopilot/restore-runbook.md): the nightly backup timer and the optional,
 * operator-owned off-host hook. `setup/aos-backup` is driven here with a stub `pnpm` on PATH, so
 * no model, plane or host is touched; the units are checked as text (systemd is not run).
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const repoRoot = resolve(import.meta.dirname, "../../..");
const script = join(repoRoot, "setup/aos-backup");
let root: string, home: string, bin: string, backups: string;

function stubPnpm(opts: { fail?: boolean } = {}) {
  writeFileSync(join(bin, "pnpm"), `#!/usr/bin/env bash
echo "$@" >> "${root}/pnpm-calls"
if [[ "$*" == "--filter @agent-plane/api backup" ]]; then
  printf '%s\\n' "> @agent-plane/api backup" "> tsx src/bin/autopilot-backup.ts"
fi
${opts.fail ? "exit 3" : `echo '{ "backup": {}, "path": "${backups}/agent-plane-20261201T033000Z.db" }'`}
`);
  chmodSync(join(bin, "pnpm"), 0o755);
}
function hook(body: string, mode = 0o700): string {
  mkdirSync(join(home, ".config/aos"), { recursive: true });
  const p = join(home, ".config/aos/backup-offhost");
  writeFileSync(p, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(p, mode);
  return p;
}
function run(env: Record<string, string> = {}) {
  const r = spawnSync("bash", [script], {
    encoding: "utf8",
    env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), AOS_REPO_DIR: repoRoot, ...env },
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "aos-backup-"));
  home = join(root, "home");
  bin = join(root, "bin");
  backups = join(root, "backups");
  for (const d of [home, bin, backups]) mkdirSync(d);
  writeFileSync(join(backups, "agent-plane-20261201T033000Z.db"), "db");
  writeFileSync(join(backups, "agent-plane-20261201T033000Z.json"), "{}");
  stubPnpm();
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("setup/aos-backup", () => {
  it("runs the P0-7b backup script and, with no hook configured, stops at the local copy", () => {
    const r = run();
    expect(r.code).toBe(0);
    expect(readFileSync(join(root, "pnpm-calls"), "utf8").trim()).toBe("--filter @agent-plane/api exec node --import tsx src/bin/autopilot-backup.ts");
    expect(r.out).toContain("local backup only");
  });

  it("fails when the backup itself fails and never reaches the hook", () => {
    stubPnpm({ fail: true });
    hook(`touch "${root}/hook-ran"`);
    const r = run();
    expect(r.code).not.toBe(0);
    expect(existsSync(join(root, "hook-ran"))).toBe(false);
  });

  it("passes the new backup and manifest to the operator's hook", () => {
    hook(`echo "$1 $2 $AOS_BACKUP_DB $AOS_BACKUP_MANIFEST" >> "${root}/hook-args"`);
    const r = run();
    expect(r.code).toBe(0);
    const db = join(backups, "agent-plane-20261201T033000Z.db"), mf = join(backups, "agent-plane-20261201T033000Z.json");
    expect(readFileSync(join(root, "hook-args"), "utf8").trim()).toBe(`${db} ${mf} ${db} ${mf}`);
  });

  it("honours AOS_BACKUP_HOOK for the hook path", () => {
    const p = join(root, "elsewhere");
    writeFileSync(p, `#!/usr/bin/env bash\ntouch "${root}/custom-ran"\n`);
    chmodSync(p, 0o700);
    expect(run({ AOS_BACKUP_HOOK: p }).code).toBe(0);
    expect(existsSync(join(root, "custom-ran"))).toBe(true);
  });

  it("fails the unit when the hook fails, saying the local copy is intact", () => {
    hook("exit 7");
    const r = run();
    expect(r.code).toBe(1);
    expect(r.out).toContain("exit 7");
    expect(r.out).toContain("intact");
  });

  it("stops a hook that outlives AOS_BACKUP_HOOK_TIMEOUT", () => {
    hook("sleep 30");
    const t = Date.now();
    const r = run({ AOS_BACKUP_HOOK_TIMEOUT: "1" });
    expect(r.code).toBe(1);
    expect(Date.now() - t).toBeLessThan(10_000);
  });

  it.each([
    ["group-writable", 0o770],
    ["world-writable", 0o707],
    ["not executable", 0o600],
  ])("refuses a hook that is %s without running it", (_n, mode) => {
    hook(`touch "${root}/hook-ran"`, mode);
    const r = run();
    expect(r.code).toBe(1);
    expect(r.out).toContain("refusing");
    expect(existsSync(join(root, "hook-ran"))).toBe(false);
  });

  it("refuses a hook that is a symlink", () => {
    const real = join(root, "real-hook");
    writeFileSync(real, `#!/usr/bin/env bash\ntouch "${root}/hook-ran"\n`);
    chmodSync(real, 0o700);
    mkdirSync(join(home, ".config/aos"), { recursive: true });
    symlinkSync(real, join(home, ".config/aos/backup-offhost"));
    const r = run();
    expect(r.code).toBe(1);
    expect(existsSync(join(root, "hook-ran"))).toBe(false);
  });
});

describe("backup timer units", () => {
  const unit = (n: string) => readFileSync(join(repoRoot, "setup", n), "utf8");

  it("the timer is nightly, jittered, catches up after downtime and installs on timers.target", () => {
    const t = unit("aos-backup.timer");
    expect(t).toMatch(/^OnCalendar=\*-\*-\* \d\d:\d\d:\d\d$/m);
    expect(t).toMatch(/^RandomizedDelaySec=\S+$/m);
    expect(t).toMatch(/^Persistent=true$/m);
    expect(t).toMatch(/^WantedBy=timers\.target$/m);
  });

  it("the service is a oneshot running setup/aos-backup, escapes `$` for systemd, and carries no destination or credential", () => {
    const s = unit("aos-backup.service");
    expect(s).toMatch(/^Type=oneshot$/m);
    expect(s).toMatch(/^ExecStart=.*\$\$\{AOS_REPO_DIR:-%h\/ai-control-plan\}\/setup\/aos-backup/m);
    expect(s).toMatch(/^EnvironmentFile=-%h\/\.config\/aos\/backup\.env$/m);
    expect(s).toMatch(/^UMask=0077$/m);
    for (const forbidden of [/token/i, /password/i, /s3:\/\//i, /ssh /i, /https?:\/\//i]) expect(s).not.toMatch(forbidden);
  });
});
