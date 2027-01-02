import { expect, it } from "vitest";
import { canInstall, checkHeadline, checkText, folderName, installFacts, nothingText } from "./look-view.js";

const check = { passed: true, finished: true, score: 92, needed: 70, summary: "It only reads files.", findings: [] };

it("says what the check found, and never that a tool is safe", () => {
  expect([checkHeadline({ check }), checkText({ check })]).toEqual(["The check found no reason to stop.", "It only reads files. Score 92 of 100. It needs 70."]);
  const no = { check: { ...check, passed: false, score: 20 } }, cut = { check: { ...check, passed: false, finished: false, score: 0 } }, off = { check: null };
  expect([checkHeadline(no), checkHeadline(cut), checkHeadline(off)]).toEqual(["The check says no.", "The check did not finish.", "Nobody checked it."]);
  expect(checkText(no)).toContain("It can’t be installed from here.");
  expect(checkText(cut)).not.toContain("Score");
  expect([{ check }, no, cut, off].map(canInstall)).toEqual([true, false, false, true]);
  expect([checkHeadline({ check }), checkText({ check }), ...installFacts({ update: false, edited: false, runs: 0, check })].join(" ")).not.toMatch(/\bsafe\b/i);
});

it("says what an install does before it is made", () => {
  expect(installFacts({ update: false, edited: false, runs: 1, check })).toEqual([
    "Your agents can use it from the next session.", "1 file in it can run on your server.", "You can turn it off or remove it in Tools.", "The check is a model’s opinion, not a promise."]);
  expect(installFacts({ update: true, edited: true, runs: 0, check: null })).toEqual([
    "Your agents use the new version from the next session.", "Your copy was changed by hand. Those changes go with the old version.", "The old version goes to the trash on your server.", "Nobody checked it for safety."]);
  expect([folderName("skills/notes"), folderName("")]).toEqual(["notes", "The whole repository"]);
  expect(nothingText("nothing-there")).toContain("no skill to install");
});
