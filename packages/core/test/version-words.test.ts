import { describe, expect, it } from "vitest";
import type { InstalledVersion, VersionUpdates } from "../src/contracts.js";
import { changeText, updateWords } from "../src/version-words.js";

const NOW = Date.parse("2026-12-31T08:50:00Z");
const updates = (over: Partial<VersionUpdates>): InstalledVersion => ({
  number: 697, commit: "c".repeat(40), installedAt: null, timeFrom: null, newest: null,
  updates: { state: "current", checkedAt: "2026-12-31T08:46:00.000Z", late: false, number: 698, changes: [{ pullRequest: 732, title: "Later" }], more: 0, notBefore: null, reasons: [], failedAt: null, wentBack: false, paused: false, ...over },
});
const words = (over: Partial<VersionUpdates>) => updateWords(updates(over), NOW, (iso) => `at ${iso.slice(11, 16)}`, (iso) => iso.slice(11, 16))!;

describe("what the update does, in words", () => {
  it.each<[string, Partial<VersionUpdates>, string, string]>([
    ["nothing newer", { state: "current", number: 697, changes: [] }, "Up to date", "Nothing waits to be installed."],
    ["on its way, with a time", { state: "coming", notBefore: "2026-12-31T09:05:00.000Z" }, "698 is on its way", "Installs when no mission runs, from 09:05."],
    ["on its way, and the time passed", { state: "coming", notBefore: "2026-12-31T08:05:00.000Z" }, "698 is on its way", "Installs when no mission runs."],
    ["a number that cannot be told", { state: "coming", number: null }, "A new version is on its way", "Installs when no mission runs."],
    ["one change that needs a person", { state: "needs-you", reasons: ["host"] }, "698 waits for you", "It changes the server’s setup, so it can’t install by itself."],
    ["three of them", { state: "needs-you", reasons: ["migration", "deps", "host"] }, "698 waits for you", "It changes existing data in the database, the packages and the server’s setup, so it can’t install by itself."],
    ["another reason", { state: "needs-you", reasons: ["disk"] }, "698 waits for you", "The server is short on disk space."],
    ["a reason it does not know", { state: "needs-you", reasons: ["constructor"] }, "698 waits for you", "Run aos-deploy --dry-run on the server to see why."],
    ["taken back", { state: "failed", wentBack: true, paused: true }, "698 didn’t start well", "697 is back and running. Updates are off until you allow them again on the server."],
    ["not built", { state: "failed" }, "698 couldn’t be installed", "697 keeps running. The next merge is a new try."],
    ["watched after the switch", { state: "installing", number: 697, changes: [] }, "Just installed", "It is watched for a few minutes. If it fails, the previous version comes back."],
    ["turned off", { state: "off", paused: true }, "Updates are off", "Nothing new installs until you allow it again on the server."],
    ["not looked", { state: "current", late: true }, "Updates aren’t being checked", "The last look was at 08:46."],
    ["a look that failed", { state: "coming", late: true, checkedAt: null }, "Updates aren’t being checked", "The last look for an update failed."],
  ])("%s", (_n, over, title, text) => { expect(words(over)).toMatchObject({ title, text }); });

  it("says nothing without an automatic update, and names a change by its pull request", () => {
    expect(updateWords({ ...updates({}), updates: null }, NOW, String, String)).toBeNull();
    expect(changeText({ pullRequest: 732, title: "Later" })).toBe("#732 Later");
    expect(changeText({ pullRequest: null, title: "A direct commit" })).toBe("A direct commit");
  });
});
