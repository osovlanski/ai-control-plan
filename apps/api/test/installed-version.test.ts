// GET /api/version: what the plane says about its own version, read from the real files of setup/aos-deploy.
import { appendFileSync, existsSync, mkdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { InstalledVersion } from "@agent-plane/core";
import { InstalledVersionReader } from "../src/modules/installed-version.js";
import { box, liveBox } from "./helpers/aos-deploy-box.js";

const TZ = process.env.TZ;
beforeEach(() => { process.env.TZ = "UTC"; });
afterEach(() => { if (TZ === undefined) delete process.env.TZ; else process.env.TZ = TZ; });

type Box = Pick<ReturnType<typeof box>, "home" | "plane" | "op">;
const cacheOf = (b: Box) => path.join(b.home, ".cache/aos-deploy");
/** The plane of the release that is live now. Each deploy starts a new one, so each view here is a new reader. */
const view = (b: Box, now = new Date()): Promise<InstalledVersion> => new InstalledVersionReader({
  planeDir: b.plane, now: () => now, checkout: realpathSync(b.op), cache: cacheOf(b), freeze: path.join(b.home, ".config/aos/deploy-freeze"),
}).view();

describe("against the real aos-deploy", () => {
  it("follows a merge from its announcement to the installed version", async () => {
    const b = await liveBox();
    await b.deploy(["--adopt"]);
    expect(await view(b)).toMatchObject({ number: 1, commit: b.deployed, installedAt: null, timeFrom: null, newest: { pullRequest: null, title: "base" }, updates: null });

    const target = b.merge();
    await b.deploy(["--from-main"], "");
    const coming = await view(b, new Date("2026-12-23T12:01:00Z"));
    expect(coming.number).toBe(1);
    expect(coming.updates).toMatchObject({ state: "coming", number: 2, more: 0, notBefore: "2026-12-23T12:15:00.000Z", reasons: [] });
    expect(coming.updates!.changes).toEqual([{ pullRequest: expect.any(Number), title: expect.stringMatching(/^Merge pull request #/) }]);
    expect(Date.now() - Date.parse(coming.updates!.checkedAt!)).toBeLessThan(60_000);

    expect((await b.deploy(["--from-main"], "", { NOW: "2026-12-23T12:20:00Z" })).code).toBe(0);
    const live = await view(b);
    expect(live).toMatchObject({ number: 2, commit: target, timeFrom: "record", newest: coming.updates!.changes[0], updates: { state: "current", number: 2, changes: [] } });
    expect(Date.now() - Date.parse(live.installedAt!)).toBeLessThan(120_000);
    expect(JSON.stringify(live)).not.toContain(b.dir);
  });

  it("says what was left to itay, and stops saying it once the run only waits", async () => {
    const b = await liveBox();
    await b.deploy(["--adopt"]);
    b.merge({ "setup/x": "1\n", "package.json": "{}\n" });
    await b.deploy(["--from-main"], "");
    expect((await view(b)).updates).toMatchObject({ state: "needs-you", number: 2, reasons: ["deps", "host"] });
    writeFileSync(path.join(cacheOf(b), "waiting"), "1\n");
    expect((await view(b)).updates).toMatchObject({ state: "coming", reasons: [] });
  });

  it("a build that fails, and a release that is taken back: failed, with the version that runs still right", async () => {
    const b = await liveBox();
    await b.deploy(["--adopt"]);
    b.merge({ BROKEN_BUILD: "x" });
    await b.deploy(["--run"]);
    expect(await view(b)).toMatchObject({ number: 1, updates: { state: "failed", wentBack: false, paused: false, number: 2, failedAt: expect.any(String) } });

    // A newer merge is a new try.
    b.g(path.join(b.dir, "work"), "rm", "-q", "BROKEN_BUILD");
    b.merge({ BROKEN_BOOT: "x" });
    await b.deploy(["--from-main"], "");
    expect((await view(b)).updates).toMatchObject({ state: "coming", number: 3 });
    expect((await b.deploy(["--run"])).out).toContain("ROLLED_BACK");
    expect(existsSync(b.freeze)).toBe(true);
    expect(await view(b)).toMatchObject({ number: 1, commit: b.deployed, updates: { state: "failed", wentBack: true, paused: true, number: 3 } });
  });
});

describe("from the files alone", () => {
  /** A box whose updates were looked at once, by a dry run that fetched main. */
  const looked = async () => { const b = box(); b.admission("open"); await b.run(); return b; };

  it("itay's switch, a switch under way, and one that stopped halfway", async () => {
    const b = await looked();
    expect((await view(b)).updates).toMatchObject({ state: "current", number: 1 });
    const freeze = path.join(b.home, ".config/aos/deploy-freeze"), mark = path.join(b.plane, "deployments/in-progress.json");
    mkdirSync(path.dirname(freeze), { recursive: true }); writeFileSync(freeze, "");
    expect((await view(b)).updates).toMatchObject({ state: "off" });
    rmSync(freeze);
    mkdirSync(path.dirname(mark), { recursive: true }); writeFileSync(mark, "{}");
    expect((await view(b)).updates).toMatchObject({ state: "installing" });
    const old = new Date(Date.now() - 20 * 60_000);
    utimesSync(mark, old, old);
    expect((await view(b)).updates).toMatchObject({ state: "needs-you", reasons: ["interrupted"] });
  });

  it("says when looks stopped by day, not by night, and that the last look failed", async () => {
    const b = await looked();
    const head = path.join(cacheOf(b), "main.git/FETCH_HEAD");
    const at = (time: string) => { const d = new Date(`2026-12-23T${time}:00Z`); utimesSync(head, d, d); };
    at("09:10");
    expect((await view(b, new Date("2026-12-23T09:35:00Z"))).updates).toMatchObject({ late: false, checkedAt: "2026-12-23T09:10:00.000Z" });
    expect((await view(b, new Date("2026-12-23T09:45:00Z"))).updates).toMatchObject({ late: true });
    at("21:50");
    for (const now of ["2026-12-23T23:00:00Z", "2026-12-24T06:00:00Z", "2026-12-24T08:15:00Z"]) expect((await view(b, new Date(now))).updates).toMatchObject({ late: false });
    expect((await view(b, new Date("2026-12-24T08:45:00Z"))).updates).toMatchObject({ late: true });
    writeFileSync(path.join(cacheOf(b), "blocked"), "3\n"); at("09:10");
    expect((await view(b, new Date("2026-12-23T09:15:00Z"))).updates).toMatchObject({ late: true });
    rmSync(path.join(cacheOf(b), "blocked")); writeFileSync(head, "");
    expect((await view(b)).updates).toMatchObject({ late: true, checkedAt: null });
  });

  it("a merge at night comes in the morning, and one that was announced late waits for the hours too", async () => {
    const b = await looked();
    const target = b.merge();
    await b.run();
    const from = async (now: string) => (await view(b, new Date(now))).updates!.notBefore;
    expect(await from("2026-12-23T12:00:00Z")).toBeNull(); // not announced yet
    expect(await from("2026-12-23T23:00:00Z")).toBe("2026-12-24T08:00:00.000Z");
    expect(await from("2026-12-24T03:00:00Z")).toBe("2026-12-24T08:00:00.000Z");
    writeFileSync(path.join(cacheOf(b), "announced"), `${target} ${Date.parse("2026-12-23T21:50:00Z") / 1000}\n`);
    expect(await from("2026-12-23T21:55:00Z")).toBe("2026-12-24T08:00:00.000Z");
  });

  it("a release that was put there by hand has the time of its build, and damaged files are no answer", async () => {
    const b = await looked();
    const dist = path.join(b.op, "apps/web/dist");
    mkdirSync(dist, { recursive: true });
    writeFileSync(path.join(dist, "build.json"), JSON.stringify({ commit: b.deployed, builtAt: "2026-12-23T10:41:00.000Z" }));
    expect(await view(b)).toMatchObject({ installedAt: "2026-12-23T10:41:00.000Z", timeFrom: "build" });
    writeFileSync(path.join(dist, "build.json"), JSON.stringify({ commit: "f".repeat(40), builtAt: "2026-12-23T10:41:00.000Z" }));
    mkdirSync(path.join(b.plane, "deployments"), { recursive: true });
    appendFileSync(path.join(b.plane, "deployments/index.jsonl"), 'not json\n[1]\n{"verdict":"PASS","target":"' + b.deployed + '","at":"yesterday"}\n');
    expect(await view(b)).toMatchObject({ installedAt: null, timeFrom: null, updates: { state: "current" } });
  });
});
