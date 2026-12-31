import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { InstalledVersion, VersionUpdates } from "@agent-plane/core";
import { api } from "../api.js";
import { timeText } from "./day-clock.js";
import { readVersion, versionView } from "./installed-version.js";
import { VersionPanel } from "./VersionCard.js";

const NOW = new Date(2026, 11, 31, 10, 50).getTime();
const at = (h: number, m: number) => new Date(2026, 11, 31, h, m).toISOString();
const version = (updates: Partial<VersionUpdates> | null = {}, over: Partial<InstalledVersion> = {}): InstalledVersion => ({
  number: 697, commit: `c0fc97b${"0".repeat(33)}`, installedAt: at(10, 41), timeFrom: "record", newest: { pullRequest: 733, title: "Count the tokens" },
  updates: updates && { state: "current", checkedAt: at(10, 46), late: false, number: 697, changes: [], more: 0, notBefore: null, reasons: [], failedAt: null, wentBack: false, paused: false, ...updates },
  ...over,
});
const later = { pullRequest: 732, title: "Later and Done" };
const html = (v: InstalledVersion) => renderToStaticMarkup(<VersionPanel view={versionView(v, NOW)!} />);

describe("the installed version on the site", () => {
  it("up to date: the number, when it was installed and when it was checked, and no layer above", () => {
    const page = html(version());
    for (const words of ["697", `Installed today at ${timeText(at(10, 41))}`, `Checked today at ${timeText(at(10, 46))}`, "c0fc97b", "Up to date", "Newest in 697", "#733", "Count the tokens"]) expect(page).toContain(words);
    expect(page).not.toContain("is-next");
  });

  it("on its way, waiting and failed: a layer above with its own bead, and what is in it", () => {
    const coming = html(version({ state: "coming", number: 698, changes: [later], notBefore: at(11, 5) }));
    for (const words of ["is-coming", "status-scheduled", "698 is on its way", "#732", `Installs when no mission runs, from ${timeText(at(11, 5))}.`]) expect(coming).toContain(words);
    expect(html(version({ state: "needs-you", number: 698, changes: [later], reasons: ["host"] }))).toContain("It changes the server’s setup");
    const failed = html(version({ state: "failed", number: 698, changes: [later], failedAt: at(11, 9), wentBack: true, paused: true }));
    for (const words of ["is-failed", "698 didn’t start well", `Tried today at ${timeText(at(11, 9))}`]) expect(failed).toContain(words);
    expect(failed).not.toContain("Checked");
  });

  it("shows three changes and counts the others", () => {
    const page = html(version({ state: "coming", number: 709, changes: Array.from({ length: 10 }, (_, i) => ({ pullRequest: 800 - i, title: `Change ${i}` })), more: 2 }));
    expect(page).toContain("Change 2"); expect(page).not.toContain("Change 3"); expect(page).toContain("and 9 more");
  });

  it("says no more than the plane does", () => {
    expect(versionView(undefined, NOW)).toBeNull();
    expect(versionView(null, NOW)).toBeNull();
    expect(versionView(version(null, { commit: null, number: null }), NOW)).toBeNull();
    const bare = html(version(null, { number: null, installedAt: null, timeFrom: null, newest: null }));
    expect(bare).toContain("c0fc97b");
    for (const words of ["Installed", "Checked", "Newest", "<h3>"]) expect(bare).not.toContain(words);
    expect(versionView(version(null, { timeFrom: "build" }), NOW)!.installed).toBe(`Built today at ${timeText(at(10, 41))}`);
    expect(versionView(version({ late: true }), NOW)).toMatchObject({ checked: null, dot: "waiting", update: { title: "Updates aren’t being checked" } });
  });
});

describe("the read", () => {
  afterEach(() => { vi.restoreAllMocks(); });
  it("is one for everything that shows it, again after a failure, and not while the last one is fresh", async () => {
    const read = vi.spyOn(api, "version").mockRejectedValueOnce(new Error("down")).mockResolvedValue(version());
    const settle = () => new Promise((r) => setTimeout(r));
    readVersion(); readVersion(); await settle();
    expect(read).toHaveBeenCalledTimes(1);
    readVersion(); await settle(); readVersion(); await settle();
    expect(read).toHaveBeenCalledTimes(2);
    readVersion(Date.now() + 31_000); await settle();
    expect(read).toHaveBeenCalledTimes(3);
  });
});
