// setup/aos-deploy --dry-run runs the gates of design section 11.4 that come before any change, and changes nothing.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { SOURCES } from "../src/modules/admission-drain.js";
import { NOW, box, lines, prNumber, prs } from "./helpers/aos-deploy-box.js";

describe("aos-deploy --dry-run: a deploy would start", () => {
  it("an owner's merge with green CI on an idle box with the workspace open: exit 0, and nothing changed", async () => {
    const b = box();
    b.admission("open");
    const target = b.merge();
    const before = { head: b.g(b.op, "rev-parse", "HEAD"), status: b.g(b.op, "status", "--porcelain"), db: createHash("sha256").update(readFileSync(b.dbPath)).digest("hex") };
    const { code, out } = await b.run();
    expect(lines(out, "REFUSE")).toEqual([]);
    expect(lines(out, "WAIT")).toEqual([]);
    expect(out).toContain(`DRY-RUN: WOULD DEPLOY ${target} over ${b.deployed}`);
    expect(code).toBe(0);
    expect(lines(out, "PASS")).toEqual(expect.arrayContaining(["workspace: open", "class: auto", "approval and CI: approved by the merge", "tasks: 0 active", "attempts: 0 not final"]));
    expect({ head: b.g(b.op, "rev-parse", "HEAD"), status: b.g(b.op, "status", "--porcelain"), db: createHash("sha256").update(readFileSync(b.dbPath)).digest("hex") }).toEqual(before);
  });
});

describe("aos-deploy --dry-run: refused, itay decides (exit 3)", () => {
  it.each([
    ["the freeze file", (b: ReturnType<typeof box>) => { mkdirSync(path.join(b.home, ".config/aos"), { recursive: true }); writeFileSync(path.join(b.home, ".config/aos/deploy-freeze"), ""); }, "freeze:"],
    ["local changes in the live checkout", (b: ReturnType<typeof box>) => writeFileSync(path.join(b.op, "a.txt"), "local edit\n"), "checkout:"],
    ["a pending restore", (b: ReturnType<typeof box>) => writeFileSync(path.join(b.plane, "restored_at.json"), "{}"), "restore:"],
    ["a rolled-back last deploy", (b: ReturnType<typeof box>) => { mkdirSync(path.join(b.plane, "deployments")); writeFileSync(path.join(b.plane, "deployments/index.jsonl"), '{"verdict":"PASS"}\n{"verdict":"ROLLED_BACK"}\n'); }, "last deploy:"],
  ])("%s", async (_name, arrange, prefix) => {
    const b = box();
    b.admission("open");
    b.merge();
    arrange(b);
    const { code, out } = await b.run();
    expect(lines(out, "REFUSE").some((l) => l.startsWith(prefix))).toBe(true);
    expect(out).toContain("DRY-RUN: REFUSED");
    expect(code).toBe(3);
  });

  it("a migration in the range needs a human deploy, even behind a later ordinary merge", async () => {
    const b = box();
    b.admission("open");
    b.merge({ "apps/api/src/db/migrations/072_x.sql": "-- x\n" });
    b.merge();
    const { code, out } = await b.run();
    expect(lines(out, "REFUSE")).toEqual(["class: needs a human deploy (see the class lines)"]);
    expect(out).toContain("class | class: human");
    expect(code).toBe(3);
  });

  it("a merge not approved by the gate is refused, with the gate's reasons shown", async () => {
    const b = box();
    b.admission("open");
    const t = b.merge();
    (prs.get(prNumber - 1) as { merged_by: { login: string } }).merged_by.login = "someone-else";
    const { code, out } = await b.run();
    expect(out).toContain("gate | REFUSE  merged-by");
    expect(lines(out, "REFUSE")).toContain("approval and CI: refused (see the gate lines)");
    expect(code).toBe(3);
    expect(t).toMatch(/^[0-9a-f]{40}$/);
  });
});

describe("aos-deploy --dry-run: wait, nothing is wrong (exit 4)", () => {
  it("the workspace closed by itay, or never set up", async () => {
    for (const phase of ["closed", "none"] as const) {
      const b = box();
      b.admission(phase);
      b.merge();
      const { code, out } = await b.run();
      expect(lines(out, "WAIT")[0]).toMatch(/^workspace: /);
      expect(code).toBe(4);
    }
  });

  it("an active task, a non-final attempt, a window within the margin, or outside the hours", async () => {
    const b = box();
    b.admission("open");
    b.merge();
    b.db.prepare("INSERT INTO tasks (id, goal, state, envelope, created_at, updated_at) VALUES ('t1','g','RUNNING','{}',?,?)").run(NOW, NOW);
    b.db.prepare("INSERT INTO autopilot_attempts (id, item_id, attempt_no, reservation_id, state, runtime_budget_ms, created_at, updated_at) VALUES ('a1','i',1,'r1','reserving',1000,?,?)").run(NOW, NOW);
    b.db.prepare("INSERT INTO autopilot_windows (id, opens_at, closes_at, max_items, created_by, created_at) VALUES ('w1','2026-12-23T12:30:00.000Z','2026-12-23T14:00:00.000Z',1,'t',?)").run(NOW);
    const { code, out } = await b.run({ HOURS: "13-22" });
    expect(lines(out, "WAIT")).toEqual([
      "hours: 12h box time, allowed 13-22",
      expect.stringMatching(/^windows: 1 open or opening within 60 min/),
      "attempts: 1 not final",
      "tasks: 1 active",
      "outstanding: 2 (task t1, reservation a1)",
    ]);
    expect(code).toBe(4);
    // A window further out than the margin, and the old task finished: those two clear.
    b.db.prepare("UPDATE autopilot_windows SET opens_at='2026-12-23T13:30:00.000Z'").run();
    b.db.prepare("UPDATE tasks SET state='DONE'").run();
    b.db.prepare("UPDATE autopilot_attempts SET state='cancelled'").run();
    expect((await b.run()).code).toBe(0);
  });

  it("work that outlives its task: whatever the plane itself counts as outstanding, with the plane's own queries", async () => {
    const source = readFileSync(new URL("../../../setup/aos-deploy", import.meta.url), "utf8");
    const copy = JSON.parse(/OUTSTANDING = (\{[\s\S]*?\n {4}\})/.exec(source)![1]!) as Record<string, string>;
    expect(copy).toEqual(Object.fromEntries(Object.entries(SOURCES).map(([kind, sql]) => [kind, sql.replace(/\s+/g, " ")])));

    const b = box();
    b.admission("open");
    b.merge();
    b.openRun();
    const { code, out } = await b.run();
    expect(lines(out, "WAIT")).toEqual(["outstanding: 1 (run r1)"]);
    expect(code).toBe(4);
    b.db.prepare("UPDATE runs SET ended_at = ?").run(NOW);
    expect((await b.run()).code).toBe(0);
  });

  it("the agent's slice: its user manager alone is idle, anything else waits", async () => {
    const b = box();
    b.admission("open");
    b.merge();
    const uid = String(userInfo().uid);
    const slice = path.join(b.cgroup, "user.slice", `user-${uid}.slice`);
    const init = path.join(slice, `user@${uid}.service`, "init.scope");
    mkdirSync(init, { recursive: true });
    const cg = (d: string, populated: 0 | 1, pids: string[] = []) => { writeFileSync(path.join(d, "cgroup.events"), `populated ${populated}\nfrozen 0\n`); writeFileSync(path.join(d, "cgroup.procs"), pids.join("\n")); };
    cg(slice, 1); cg(path.dirname(init), 1); cg(init, 1, ["10", "11"]);
    for (const [pid, comm] of [["10", "systemd"], ["11", "(sd-pam)"], ["12", "node"]] as const) {
      mkdirSync(path.join(b.dir, "proc", pid), { recursive: true });
      writeFileSync(path.join(b.dir, "proc", pid, "comm"), `${comm}\n`);
    }
    expect((await b.run()).code).toBe(0);
    const session = path.join(slice, "session-3.scope");
    mkdirSync(session);
    cg(session, 1, ["12"]);
    const { code, out } = await b.run();
    expect(lines(out, "WAIT")).toEqual([`agent slice: user-${uid}.slice/session-3.scope busy`]);
    expect(code).toBe(4);
  });
});

describe("aos-deploy: never a go by accident (exit 2)", () => {
  it("without a mode, with a bad target, an unreachable main, or a missing database", async () => {
    const b = box();
    b.admission("open");
    b.merge();
    const none = await b.run({}, []);
    expect(none.code).toBe(2);
    expect(none.out).toContain("say what to do");
    expect((await b.run({}, ["--dry-run", "--run"])).code).toBe(2);
    expect((await b.run({}, ["--dry-run", "--target", "main"])).code).toBe(2);
    expect((await b.run({}, ["--from-main", "--target", "0".repeat(40)])).code).toBe(2);
    const offline = await b.run({ REPO_URL: path.join(b.dir, "nowhere") });
    expect(offline.out).toContain("BLOCKED fetch:");
    expect(offline.code).toBe(2);
    const gone = await b.run({ PLANE_DIR: path.join(b.dir, "no-plane") });
    expect(gone.out).toContain("BLOCKED database:");
    expect(gone.code).toBe(2);
  });

  it("nothing new on main is not a refusal", async () => {
    const b = box();
    b.admission("open");
    const { code, out } = await b.run();
    expect(out).toContain(`UP TO DATE: ${b.deployed}`);
    expect(code).toBe(4);
  });
});
