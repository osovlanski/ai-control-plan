// setup/aos-deploy --adopt, --run and --from-main (design section 12), up to and including a good deploy.
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { lines, liveBox, rules, runs } from "./helpers/aos-deploy-box.js";

// Each run is a whole deploy: a dozen processes, and a plane that has to be waited for.
vi.setConfig({ testTimeout: 60_000 });

describe("aos-deploy --adopt", () => {
  it("moves the checkout behind a link without a restart, and keeps its worktrees working", async () => {
    const b = await liveBox();
    const wt = path.join(b.dir, "wt");
    b.g(b.op, "worktree", "add", "-q", "--detach", wt);
    expect((await b.deploy(["--run"], "yes\n")).code).toBe(4); // nothing new yet
    b.merge();
    const early = await b.deploy(["--run"]);
    expect(lines(early.out, "REFUSE")[0]).toMatch(/^layout: /);
    expect(early.code).toBe(3);

    expect((await b.deploy(["--adopt"], "no\n")).code).toBe(3);
    expect(lstatSync(b.op).isSymbolicLink()).toBe(false);
    const done = await b.deploy(["--adopt"]);
    expect(done.out).toContain("ADOPT: DONE");
    expect(done.code).toBe(0);
    expect(path.dirname(realpathSync(b.op))).toBe(realpathSync(b.releases));
    expect(b.g(b.op, "rev-parse", "HEAD")).toBe(b.deployed);
    expect(b.restarts()).toBe(0);
    expect(readFileSync(path.join(wt, ".git"), "utf8")).toContain(realpathSync(b.op));
    expect((await b.deploy(["--adopt"])).out).toContain("already done");

    // After a switch the old checkout is no longer behind OP, and its worktree still works.
    expect((await b.deploy(["--run"])).code).toBe(0);
    expect(b.g(wt, "rev-parse", "HEAD")).toBe(b.deployed);
  });

  it("puts the checkout back when the plane does not pass afterwards, and refuses a unit that runs elsewhere", async () => {
    const b = await liveBox();
    process.kill(Number(readFileSync(path.join(b.state, "pid"), "utf8")));
    const failed = await b.deploy(["--adopt"]);
    expect(failed.out).toContain("is a plain checkout again");
    expect(failed.code).toBe(1);
    expect(lstatSync(b.op).isSymbolicLink()).toBe(false);
    const elsewhere = await b.deploy(["--adopt"], "yes\n", { OP: b.home + "/../work" });
    expect(elsewhere.out).toContain("so a switch would not reach it");
    expect(elsewhere.code).toBe(3);
  });
});

describe("aos-deploy: a real deploy", () => {
  it("--run: builds beside the live release, switches, restarts once, records PASS", async () => {
    const b = await liveBox();
    await b.deploy(["--adopt"]);
    const target = b.merge();
    const no = await b.deploy(["--run"], "");
    expect(no.out).toContain("Not confirmed");
    expect(no.code).toBe(3);
    const { code, out } = await b.deploy(["--run"]);
    expect(out).toContain("PASS: the new release is live");
    expect(code).toBe(0);
    expect(await b.served()).toBe(target);
    expect(realpathSync(b.op)).toBe(path.join(realpathSync(b.releases), target));
    expect(b.restarts()).toBe(1);
    expect(b.index()).toMatchObject([{ verdict: "PASS", previous: b.deployed, target, trigger: "run" }]);
    expect(existsSync(b.progress)).toBe(false);
    expect(existsSync(b.freeze)).toBe(false);
    const dir = readdirSync(path.join(b.plane, "deployments")).find((d) => d.startsWith("oci-operator-"))!;
    expect(readFileSync(path.join(b.plane, "deployments", dir, "README.md"), "utf8")).toMatch(/aos-deploy .*: PASS[\s\S]*Backup: \/b\/x\.db[\s\S]*class: auto/);
    expect((await b.deploy(["--run"])).out).toContain("UP TO DATE");
  });

  it.each([
    ["a build that fails", "BROKEN_BUILD", "did not build"],
    ["a config the new release refuses", "BROKEN_CONFIG", "refuses the live config"],
    ["a config check that says nothing", "SILENT_CONFIG", "refuses the live config"],
  ])("%s: FAIL before the switch, the running plane is not touched, and no unattended retry", async (_n, marker, reason) => {
    const b = await liveBox();
    await b.deploy(["--adopt"]);
    const target = b.merge({ [marker]: "x" });
    const { code, out } = await b.deploy(["--run"]);
    expect(out).toContain(reason);
    expect(code).toBe(1);
    expect(b.restarts()).toBe(0);
    expect(await b.served()).toBe(b.deployed);
    expect(b.index()).toMatchObject([{ verdict: "FAIL", target }]);
    const again = await b.deploy(["--from-main"]);
    expect(lines(again.out, "REFUSE")).toEqual([expect.stringMatching(/^failed before: /)]);
    expect(again.code).toBe(3);
  });

  it("no good backup: no deploy", async () => {
    const b = await liveBox();
    await b.deploy(["--adopt"]);
    b.merge();
    writeFileSync(path.join(b.state, "backup-fails"), "");
    const { code, out } = await b.deploy(["--run"]);
    expect(out).toContain("no good backup");
    expect(code).toBe(1);
    expect(b.restarts()).toBe(0);
  });
});

describe("aos-deploy --from-main: unattended", () => {
  it("announces first, waits the cooling-off, then deploys without a question", async () => {
    const b = await liveBox();
    await b.deploy(["--adopt"]);
    const target = b.merge();
    const first = await b.deploy(["--from-main"], "");
    expect(lines(first.out, "WAIT")).toEqual([expect.stringMatching(/^announcement: sent now/)]);
    expect(first.code).toBe(4);
    expect(b.messages).toEqual([expect.stringMatching(new RegExp(`^/FAKE-topic-not-real PR \\d+: אין כרטיס\n\nmain is at ${target.slice(0, 7)}\\. .*touch .*deploy-freeze$`))]);
    const early = await b.deploy(["--from-main"], "", { NOW: "2026-12-23T12:10:00Z" });
    expect(early.code).toBe(4);
    expect(b.messages).toHaveLength(1);
    expect(b.restarts()).toBe(0);
    const { code, out } = await b.deploy(["--from-main"], "", { NOW: "2026-12-23T12:20:00Z" });
    expect(out).toContain("announcement: sent 20 min ago");
    expect(code).toBe(0);
    expect(await b.served()).toBe(target);
    expect(b.messages.at(-1)).toContain("PASS:");
  });

  it("without a topic, with a readable one, or with ntfy down, nothing deploys", async () => {
    const b = await liveBox();
    await b.deploy(["--adopt"]);
    b.merge();
    expect(lines((await b.deploy(["--from-main"], "", { TOPIC_FILE: path.join(b.dir, "none") })).out, "REFUSE")).toEqual([expect.stringMatching(/^notification: /)]);
    expect((await b.deploy(["--from-main"], "", { NTFY_SERVER: "http://127.0.0.1:9" })).code).toBe(2);
    chmodSync(b.topic, 0o644);
    expect((await b.deploy(["--from-main"], "")).code).toBe(2);
    expect(b.messages).toEqual([]);
    expect(b.restarts()).toBe(0);
  });

  it("a merge that needs a human is told once, not every ten minutes", async () => {
    const b = await liveBox();
    await b.deploy(["--adopt"]);
    b.merge({ "apps/api/src/db/migrations/099_x.sql": "-- x\n" });
    for (let i = 0; i < 3; i++) expect((await b.deploy(["--from-main"], "")).code).toBe(3);
    b.merge(); // an ordinary merge behind it changes nothing for itay
    expect((await b.deploy(["--from-main"], "")).code).toBe(3);
    expect(b.messages).toEqual([expect.stringContaining("needs you (class)")]);
    expect(b.index()).toMatchObject([{ verdict: "REFUSED" }]);
  });

  it("refuses while main has no ruleset, and itay's own --run does not", async () => {
    const b = await liveBox();
    await b.deploy(["--adopt"]);
    b.merge();
    rules.length = 0;
    const { code, out } = await b.deploy(["--from-main"], "");
    expect(out).toContain("REFUSE  unprotected: the ruleset of main lacks: pull_request, non_fast_forward, required_status_checks (check)");
    expect(code).toBe(3);
    expect((await b.deploy(["--run"])).code).toBe(0);
  });

  it("tells once about a check that never started, a tool that is missing, and a wait of a day", async () => {
    const b = await liveBox();
    await b.deploy(["--adopt"]);
    const target = b.merge();
    runs.set(target, [{ id: 2, name: "readiness", status: "completed", conclusion: "success" }]);
    for (const NOW of ["2026-12-23T12:00:00Z", "2026-12-23T12:10:00Z"]) expect((await b.deploy(["--from-main"], "", { NOW })).code).toBe(3); // merged at 11:00
    expect(b.messages).toEqual([expect.stringContaining("needs you (approval and CI: ci-missing)")]);

    // A PATH like the timer's, without node.
    const bare = path.join(b.dir, "bare");
    mkdirSync(bare);
    for (const dir of ["/usr/bin", "/bin"]) for (const t of ["bash", "git", "python3", "df", "curl", "stat", "tr", "cat", "date", "dirname", "id", "mkdir", "rm"]) {
      if (existsSync(path.join(dir, t)) && !existsSync(path.join(bare, t))) symlinkSync(path.join(dir, t), path.join(bare, t));
    }
    for (let i = 0; i < 8; i++) expect((await b.deploy(["--from-main"], "", { TOOLS_PATH: bare })).code).toBe(2);
    expect(b.messages).toHaveLength(2);
    expect(b.messages[1]).toContain("node is not installed, or not on PATH");

    runs.set(target, ["check", "readiness"].map((name, id) => ({ id, name, status: "completed", conclusion: "success" })));
    b.db.prepare("INSERT INTO tasks (id, goal, state, envelope, created_at, updated_at) VALUES ('t1','g','RUNNING','{}','x','x')").run();
    for (const NOW of ["2026-12-23T13:00:00Z", "2026-12-23T14:00:00Z", "2026-12-24T13:00:00Z", "2026-12-24T14:00:00Z"]) expect((await b.deploy(["--from-main"], "", { NOW })).code).toBe(4);
    expect(b.messages.slice(2)).toEqual([expect.stringContaining("main is at"), expect.stringContaining("has waited for a day (tasks, outstanding)")]);
  });
});
