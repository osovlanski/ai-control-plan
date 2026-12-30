import { expect, it } from "vitest";
import { ApiError, type CockpitInstructions } from "../api.js";
import { fileWords, firstFile, firstPlace, instructionsHeadline, instructionsTrouble, list, partsOf, rowMiddle, sizeWords, type InstructionFile } from "./instructions-view.js";

const file = (over: Partial<InstructionFile> = {}): InstructionFile => ({ assistant: "claude", name: "CLAUDE.md", state: "ok", inState: 1, files: 1, parts: ["tests"], size: 800, ...over });
const part = (name: string) => ({ name, about: "", assistants: ["claude" as const], size: 400, long: false });
const view = (over: Partial<CockpitInstructions> = {}): CockpitInstructions => ({ checkedAt: "2026-12-30T08:00:00Z", on: true, parts: [part("tests"), part("commits")], places: [{ name: null, files: [file()] }], unreadable: [], today: null, ...over });
const at = (...states: Array<InstructionFile["state"]>) => view({ places: states.map(state => ({ name: "shop", files: [file(), file({ assistant: "codex", state })] })) });

it("opens on what a person did last, before what Cockpit still has to write", () => {
  expect(instructionsHeadline(view(), undefined)).toBe("Every agent is up to date.");
  expect(instructionsHeadline(at("behind", "edited"), undefined)).toBe("One file was edited by hand.");
  expect(instructionsHeadline(at("behind", "behind"), undefined)).toBe("Two files are behind.");
  expect(instructionsHeadline(at("unwritten"), undefined)).toBe("One file is not written yet.");
  expect(instructionsHeadline(view({ parts: [], places: [] }), undefined)).toBe("No shared instructions yet.");
  expect(instructionsHeadline(view({ on: false }), undefined)).toBe("Shared instructions are off.");
  expect(instructionsHeadline(view({ places: [] }), undefined)).toBe("No agent has a file yet.");
  expect(instructionsHeadline(undefined, new ApiError("off", 503, undefined, null))).toBe("The link to Cockpit is off.");
  expect(instructionsTrouble(new ApiError("registry.read required", 403, undefined, null))).toContain("Add registry.read to its grants");
});

it("starts at the place and the file that need a look", () => {
  const places = at("ok", "behind", "edited").places;
  expect([firstPlace(places), firstFile(places[2]!)]).toEqual([2, 1]);
  expect([firstPlace(at("ok").places), firstFile(at("ok").places[0]!)]).toEqual([0, 0]);
  expect(partsOf(view().places[0]!, view().parts).map(p => p.name)).toEqual(["tests"]);
  expect([rowMiddle(0, 2), rowMiddle(1, 2)]).toEqual([25, 75]);
});

it("says what happened to a file, also when Cursor has several", () => {
  expect(fileWords(file())).toBe("CLAUDE.md matches your parts.");
  expect(fileWords(file({ state: "edited" }))).toBe("CLAUDE.md was changed by hand. Cockpit does not write over it until you decide.");
  const cursor = (state: InstructionFile["state"], inState: number) => fileWords(file({ assistant: "cursor", name: "rules", files: 3, state, inState }));
  expect(cursor("ok", 3)).toBe("All 3 rule files match your parts.");
  expect(cursor("behind", 1)).toBe("A part changed after 1 of its 3 rule files was written, so Cursor still reads the old text.");
  expect(cursor("left", 2)).toBe("2 of its 3 rule files come from a part that is gone.");
  expect([sizeWords(1), sizeWords(800), sizeWords(41_200)]).toEqual(["1 character", "800 characters", "About 41,000 characters"]);
  expect([list(["a"]), list(["a", "b", "c"])]).toEqual(["a", "a, b and c"]);
});
