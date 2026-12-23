// setup/aos-deploy (design section 12): what happens after the switch, and work that starts during a deploy.
import { spawn } from "node:child_process";
import { existsSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { NOW, lines, liveBox } from "./helpers/aos-deploy-box.js";

// Each run is a whole deploy: a dozen processes, and a plane that has to be waited for.
vi.setConfig({ testTimeout: 60_000 });

describe("aos-deploy: after the switch", () => {
  it.each([
    ["does not boot", "BROKEN_BOOT"],
    ["boots and does not serve the web", "BROKEN_WEB"],
    ["no longer enforces admission", "UNGUARDED"],
  ])("a release that %s is rolled back, and automatic deploys freeze until itay removes the file", async (_n, marker) => {
    const b = await liveBox();
    await b.deploy(["--adopt"]);
    const target = b.merge({ [marker]: "x" });
    const { code, out } = await b.deploy(["--run"], "yes\n", { WAIT: "3" });
    expect(out).toContain("ROLLED_BACK:");
    expect(code).toBe(1);
    expect(await b.served()).toBe(b.deployed);
    expect(b.g(b.op, "rev-parse", "HEAD")).toBe(b.deployed);
    expect(b.restarts()).toBe(2);
    expect(b.index()).toMatchObject([{ verdict: "ROLLED_BACK", target, frozen: true }]);
    expect(existsSync(b.progress)).toBe(false);
    expect(b.messages.at(-1)).toContain("ROLLED_BACK");

    b.merge({ [marker]: "y" });
    const told = b.messages.length;
    expect(lines((await b.deploy(["--from-main"])).out, "REFUSE")).toEqual([expect.stringMatching(/^freeze: /)]);
    expect(b.messages).toHaveLength(told); // the rollback already said it
    rmSync(b.freeze);
    b.g(path.join(b.dir, "work"), "rm", "-q", marker);
    const fixed = b.merge();
    const ok = await b.deploy(["--run"]);
    expect(ok.out).toContain("itay removed the freeze");
    expect(ok.code).toBe(0);
    expect(await b.served()).toBe(fixed);
  });

  it("a reader of the output that goes away after the switch (`| tee log`) does not stop the rollback", async () => {
    const b = await liveBox();
    await b.deploy(["--adopt"]);
    const target = b.merge({ BROKEN_WEB: "x" });
    const { code } = await b.deploy(["--run"], "yes\n", { WAIT: "3" }, "== switching to");
    expect(code).toBe(1);
    expect(await b.served()).toBe(b.deployed);
    expect(b.index()).toMatchObject([{ verdict: "ROLLED_BACK", target, frozen: true }]);
    expect(existsSync(b.progress)).toBe(false);
    expect(b.messages.at(-1)).toContain("ROLLED_BACK");
  });

  it("neither release passes: ROLLBACK_FAILED, and every later run refuses until itay has looked", async () => {
    const b = await liveBox();
    await b.deploy(["--adopt"]);
    b.merge();
    writeFileSync(path.join(b.state, "on-restart"), `kill $(cat ${b.state}/pid)`); // nothing boots any more
    const { code, out } = await b.deploy(["--run"], "yes\n", { WAIT: "1" });
    expect(out).toContain("ROLLBACK_FAILED:");
    expect(code).toBe(1);
    expect(b.g(b.op, "rev-parse", "HEAD")).toBe(b.deployed);
    expect(existsSync(b.progress)).toBe(true);
    rmSync(b.freeze);
    const later = await b.deploy(["--run"]);
    expect(lines(later.out, "REFUSE")[0]).toMatch(/^interrupted: /);
    expect(later.code).toBe(3);
  });

  it("work that starts during the build stops the switch, and the next run reuses the build", async () => {
    const b = await liveBox();
    await b.deploy(["--adopt"]);
    const target = b.merge();
    b.db.prepare("INSERT INTO tasks (id, goal, state, envelope, created_at, updated_at) VALUES ('t1','g','DONE','{}',?,?)").run(NOW, NOW);
    b.hook("on-backup", ["UPDATE tasks SET state='RUNNING'"]);
    const busy = await b.deploy(["--run"]);
    expect(busy.out).toContain("The box is not idle any more");
    expect(busy.code).toBe(4);
    expect(b.restarts()).toBe(0);
    expect(b.index()).toEqual([]);
    rmSync(path.join(b.state, "on-backup"));
    b.db.prepare("UPDATE tasks SET state='DONE'").run();
    const { code, out } = await b.deploy(["--run"]);
    expect(out).toContain("build: reusing");
    expect(code).toBe(0);
    expect(await b.served()).toBe(target);
  });

  it("a run that starts during the last config check is seen before the restart", async () => {
    const b = await liveBox();
    await b.deploy(["--adopt"]);
    b.merge();
    b.openRun(NOW);
    b.hook("on-config", ["UPDATE runs SET ended_at = NULL"]);
    const { code, out } = await b.deploy(["--run"]);
    expect(lines(out, "WAIT")).toContain("outstanding: 1 (run r1)");
    expect(code).toBe(4);
    expect(b.restarts()).toBe(0);
  });

  it("itay closing the workspace during the deploy is not a fault of the build", async () => {
    const b = await liveBox();
    await b.deploy(["--adopt"]);
    b.merge();
    b.hook("on-restart", [
      "INSERT INTO admission_audit SELECT generation+1, 'close-x', event FROM admission_audit ORDER BY generation DESC LIMIT 1",
      "UPDATE workspace_admission SET snapshot=json_set(snapshot,'$.state.phase','closing')",
    ]);
    const { code, out } = await b.deploy(["--run"]);
    expect(out).toContain("workspace: changed by its owner during the deploy, now closing");
    expect(code).toBe(0);
  });

  it("keeps the live and the previous release and removes older builds, never the adopted checkout", async () => {
    const b = await liveBox();
    await b.deploy(["--adopt"]);
    const shas: string[] = [];
    for (let i = 0; i < 3; i++) { shas.push(b.merge()); expect((await b.deploy(["--run"], "yes\n", { KEEP: "1" })).code).toBe(0); }
    const left = readdirSync(b.releases).filter((d) => !d.endsWith(".ready"));
    expect(left.filter((d) => /^[0-9a-f]{40}$/.test(d)).sort()).toEqual(shas.slice(1).sort());
    expect(left.some((d) => d.startsWith("adopted-"))).toBe(true);
  });

  it("keeps an old release while a process works in it", async () => {
    const b = await liveBox();
    await b.deploy(["--adopt"]);
    const next = async () => { const sha = b.merge(); expect((await b.deploy(["--run"], "yes\n", { KEEP: "1" })).code).toBe(0); return sha; };
    const first = await next();
    const session = spawn("sleep", ["300"], { cwd: path.join(realpathSync(b.op), "apps"), stdio: "ignore" });
    try {
      await next(); await next();
      expect(existsSync(path.join(b.releases, first))).toBe(true);
    } finally { session.kill(); await new Promise((r) => session.once("exit", r)); }
    await next();
    expect(existsSync(path.join(b.releases, first))).toBe(false);
  });
});
