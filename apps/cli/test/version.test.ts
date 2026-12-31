/** `aos version`, the first line of `aos status` and the shell's banner: the plane's own version, never this package's. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { InstalledVersion } from "@agent-plane/core";
import { shellBanner } from "../src/shell-banner.js";
import { versionText } from "../src/version.js";
import { aos, bootPlane, type Plane } from "./helpers.js";

const TZ = process.env.TZ;
beforeEach(() => { process.env.TZ = "Asia/Jerusalem"; });
let plane: Plane | undefined;
afterEach(async () => { if (TZ === undefined) delete process.env.TZ; else process.env.TZ = TZ; await plane?.close(); plane = undefined; });

const NOW = Date.parse("2026-12-31T08:50:00Z");
const installed: InstalledVersion = {
  number: 697, commit: `c0fc97b${"0".repeat(33)}`, installedAt: "2026-12-31T08:41:00.000Z", timeFrom: "record", newest: { pullRequest: 733, title: "Count the tokens" },
  updates: { state: "coming", checkedAt: "2026-12-31T08:46:00.000Z", late: false, number: 698, changes: [{ pullRequest: 732, title: "Later and Done" }], more: 0, notBefore: "2026-12-31T09:05:00.000Z", reasons: [], failedAt: null, wentBack: false, paused: false },
};
const answering = (body: unknown, status = 200): typeof fetch => (input, init) =>
  new URL(String(input)).pathname === "/api/version" ? Promise.resolve(Response.json(body, { status })) : fetch(input, init);

describe("aos version", () => {
  it("says the version, when it was installed, the newest change and what comes next, in local time", () => {
    expect(versionText(installed, NOW)).toBe([
      "Agentic OS 697 (c0fc97b)",
      "Installed  2026-12-31 10:41",
      "Newest     #733 Count the tokens",
      "Updates    698 is on its way. Installs when no mission runs, from 11:05.",
      "           #732 Later and Done",
      "Checked    2026-12-31 10:46",
    ].join("\n"));
  });

  it("does not claim more than the plane knows", () => {
    expect(versionText({ ...installed, number: null, timeFrom: "build", updates: null }, NOW)).toBe([
      "Agentic OS commit c0fc97b",
      "Built      2026-12-31 10:41",
      "Newest     #733 Count the tokens",
      "Updates    No automatic update is set up here.",
    ].join("\n"));
    expect(versionText({ number: null, commit: null, installedAt: null, timeFrom: null, newest: null, updates: null }, NOW).split("\n")[0]).toBe("Agentic OS unknown");
  });

  it("reads a real plane, prints the read as JSON, and says when the plane is too old for it", async () => {
    plane = await bootPlane();
    const json = await aos(plane, ["--json"], { group: "version" });
    expect(json.code, json.err).toBe(0);
    const body = JSON.parse(json.out) as InstalledVersion;
    expect(body.commit).toMatch(/^[0-9a-f]{40}$/);
    expect((await aos(plane, [], { group: "version" })).out).toContain(body.commit!.slice(0, 7));
    const old = await aos(plane, [], { group: "version", fetchImpl: answering({ error: "not found" }, 404) });
    expect(old).toMatchObject({ code: 1, out: "", err: expect.stringContaining("older than the version read") });
    expect((await aos(plane, ["extra"], { group: "version" })).code).toBe(2);
  });

  it("is in the first line of aos status, which still answers on an older plane", async () => {
    plane = await bootPlane();
    plane.built.scheduler.startTimer();
    expect((await aos(plane, [], { group: "status", fetchImpl: answering(installed) })).out).toMatch(/^Plane ok · version 697, installed 2026-12-31 10:41 · workspace personal · API /);
    const old = await aos(plane, [], { group: "status", fetchImpl: answering({}, 404) });
    expect(old.code, old.err).toBe(0);
    expect(old.out).toMatch(/^Plane ok · workspace personal · API /);
  });
});

it("the shell's banner names the version it was given, and none without one", () => {
  expect(shellBanner(10, false, "697")).toBe("Agentic OS 697\nMission shell");
  expect(shellBanner(80, false, "697")).toContain("   Agentic OS 697");
  expect(shellBanner(10, false)).toBe("Agentic OS\nMission shell");
});
