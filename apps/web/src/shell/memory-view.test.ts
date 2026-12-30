import { describe, expect, it } from "vitest";
import { ApiError, type CockpitMemory } from "../api.js";
import { beadSize, fits, memoryHeadline, memoryTrouble, spot, type Note, type Waiting } from "./memory-view.js";

const note = (name: string, over: Partial<Note> = {}): Note => ({ name, about: "", project: "ai-control-plan", kind: "note", changedAt: null, x: .5, y: .5, tidy: [], ...over });
const memory = (over: Partial<CockpitMemory> = {}): CockpitMemory => ({ checkedAt: "2026-12-30T08:00:00Z", notes: [note("build"), note("plan", { kind: "index" })], links: [], more: 0, checked: true, inbox: { on: true, waiting: [] }, ...over });
const waiting = (n: number) => ({ on: true, waiting: Array.from({ length: n }, (_, i) => ({ id: `p${i}` }) as Waiting) });

describe("the headline", () => {
  it("says what waits, and does not call an unanswered inbox empty", () => {
    expect(memoryHeadline(memory({ inbox: waiting(1) }), undefined)).toBe("One note waits for you.");
    expect(memoryHeadline(memory({ inbox: waiting(12) }), undefined)).toBe("12 notes wait for you.");
    expect(memoryHeadline(memory(), undefined)).toBe("Nothing waits for you.");
    expect(memoryHeadline(memory({ inbox: null }), undefined)).toBe("1 note kept.");
    expect(memoryHeadline(memory({ inbox: { on: false, waiting: [] }, notes: [] }), undefined)).toBe("No notes yet.");
    expect(memoryHeadline(memory({ inbox: null, notes: null }), undefined)).toBe("Cockpit did not give its notes.");
    expect(memoryHeadline(undefined, undefined)).toBe("Asking Cockpit");
  });
  it("tells a link that is off, a silent Cockpit and a missing grant apart", () => {
    const [off, silent, refused] = [["off", 503], ["no answer", 502], ["memory.read required", 403]].map(([m, s]) => new ApiError(m as string, s as number, undefined, null)) as [ApiError, ApiError, ApiError];
    expect([off, silent, refused].map(e => memoryHeadline(undefined, e))).toEqual(["The link to Cockpit is off.", "Cockpit does not answer.", "The notes can’t be read."]);
    expect(memoryTrouble(silent)).toBeNull();
    expect(memoryTrouble(refused)).toContain("Add memory.read to its grants");
  });
});

it("finds notes by a word in the name or the line about it, inside a group", () => {
  const notes = [note("Build", { tidy: ["stale"] }), note("login", { about: "the build needs it" }), note("other", { tidy: ["stale"] })];
  expect(fits(notes, "", undefined)).toEqual([0, 1, 2]);
  expect(fits(notes, " build ", undefined)).toEqual([0, 1]);
  expect(fits(notes, "build", "stale")).toEqual([0]);
});

it("keeps every bead on the map, smaller when there are many", () => {
  expect(spot({ x: 0, y: 1 })).toEqual({ left: 6, top: 94 });
  expect([beadSize("note", 20), beadSize("note", 100), beadSize("note", 300)]).toEqual([28, 20, 13]);
  expect(beadSize("index", 20)).toBeGreaterThan(beadSize("note", 20));
});
