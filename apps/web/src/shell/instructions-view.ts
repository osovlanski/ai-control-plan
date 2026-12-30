/** What the Instructions page says about the files that tell each agent how to work. A state it was not given is never called up to date. */
import type { CockpitInstructions } from "../api.js";
import { cockpitDown, cockpitTrouble, NUMBER, things } from "./health-view.js";

export type InstructionFile = CockpitInstructions["places"][number]["files"][number];
export type Place = CockpitInstructions["places"][number];
export type Part = CockpitInstructions["parts"][number];
type Assistant = InstructionFile["assistant"];
export const AGENT: Record<Assistant, string> = { claude: "Claude Code", codex: "Codex", cursor: "Cursor", copilot: "Copilot" };
export const FILE_STATE: Record<InstructionFile["state"], string> = { ok: "Up to date", edited: "Edited by hand", behind: "Behind", unwritten: "Not written yet", left: "Left over" };
export const placeName = (place: string | null): string => place ?? "Every project";

const inState = (view: CockpitInstructions, state: InstructionFile["state"]) => view.places.flatMap(p => p.files).reduce((sum, f) => sum + (f.state === state ? f.inState : 0), 0);
export function instructionsHeadline(view: CockpitInstructions | undefined, error: Error | undefined): string {
  if (error) return cockpitDown(error) ?? "The instructions can’t be read.";
  if (!view) return "Asking Cockpit";
  if (!view.on) return "Shared instructions are off.";
  if (!view.parts.length) return "No shared instructions yet.";
  const say = (n: number, one: string, many: string) => `${NUMBER[n] ?? n} ${n === 1 ? `file ${one}` : `files ${many}`}.`;
  const edited = inState(view, "edited"), behind = inState(view, "behind"), unwritten = inState(view, "unwritten"), left = inState(view, "left");
  if (edited) return say(edited, "was edited by hand", "were edited by hand");
  if (behind) return say(behind, "is behind", "are behind");
  if (unwritten) return say(unwritten, "is not written yet", "are not written yet");
  if (left) return say(left, "is left over", "are left over");
  return view.places.length ? "Every agent is up to date." : "No agent has a file yet.";
}
export const instructionsTrouble = (error: Error): string | null => cockpitTrouble(error, "registry.read", "the instructions");

/** The place that opens first: the one with a file that needs a look. */
const URGENT: ReadonlyArray<InstructionFile["state"]> = ["edited", "behind", "unwritten", "left"];
export const firstPlace = (places: readonly Place[]): number => {
  for (const state of URGENT) { const at = places.findIndex(p => p.files.some(f => f.state === state)); if (at >= 0) return at; }
  return 0;
};
export const firstFile = (place: Place): number => Math.max(0, URGENT.map(state => place.files.findIndex(f => f.state === state)).find(at => at >= 0) ?? 0);

/** The parts that feed a place, in the order Cockpit writes them. */
export const partsOf = (place: Place, parts: readonly Part[]): Part[] => {
  const used = new Set(place.files.flatMap(f => f.parts));
  return parts.filter(p => used.has(p.name));
};
/** Where the row's middle is, in percent, with the rows spread evenly. */
export const rowMiddle = (at: number, of: number): number => (at + .5) / of * 100;

export function fileWords(f: InstructionFile): string {
  const all = f.files > 1, some = all && f.inState < f.files, which = some ? `${f.inState} of its ${f.files} rule files` : all ? `All ${f.files} rule files` : f.name;
  const one = !all || some && f.inState === 1;
  switch (f.state) {
    case "ok": return `${all ? `${which} match` : `${which} matches`} your parts.`;
    case "edited": return `${which} ${one ? "was" : "were"} changed by hand. Cockpit does not write over it until you decide.`;
    case "behind": return `A part changed after ${which} ${one ? "was" : "were"} written, so ${AGENT[f.assistant]} still reads the old text.`;
    case "unwritten": return `Cockpit has not written ${which === f.name ? `your parts into ${which}` : which} yet, so ${AGENT[f.assistant]} does not read them.`;
    case "left": return `${which} ${one ? "comes" : "come"} from a part that is gone.`;
  }
}
export const sizeWords = (bytes: number): string => bytes < 1000 ? things(bytes, "character") : `About ${Math.round(bytes / 1000)},000 characters`;
export const list = (names: readonly string[]): string => names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
