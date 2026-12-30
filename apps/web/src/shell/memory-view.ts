/** What the Memory page says about the notes Cockpit keeps. A read that failed is said, never shown as an empty shelf. */
import { ApiError, type CockpitMemory } from "../api.js";
import { registryError } from "./AppsTabs.js";
import { NUMBER, things } from "./health-view.js";

export type Note = NonNullable<CockpitMemory["notes"]>[number];
export type Waiting = NonNullable<CockpitMemory["inbox"]>["waiting"][number];
export type Tidy = Note["tidy"][number];
/** The groups of notes worth a look, in the order of the buttons. */
export const TIDY: ReadonlyArray<{ kind: Tidy; name: string; text: string }> = [
  { kind: "stale", name: "Old", text: "Nobody touched it for months. It may not be true any more." },
  { kind: "orphan", name: "Alone", text: "No note links to it and no index lists it, so an agent will hardly find it." },
  { kind: "ghost", name: "Missing", text: "Other notes link to it, but nobody wrote it." },
  { kind: "duplicate", name: "Twice", text: "Another note says nearly the same." },
  { kind: "unindexed", name: "Not listed", text: "Its repository’s index does not list it." },
  { kind: "oversized", name: "Long", text: "It holds more than one thing, and would read better as a few notes." },
];
export const WAITING_KIND: Record<Waiting["kind"], string> = { decision: "Decision", gotcha: "Watch out", fact: "Fact" };

/** The places in the list of the notes that fit the word and the group. */
export function fits(notes: readonly Note[], word: string, group: Tidy | undefined): number[] {
  const q = word.trim().toLowerCase();
  return notes.flatMap((n, i) => (!q || `${n.name} ${n.about}`.toLowerCase().includes(q)) && (!group || n.tidy.includes(group)) ? [i] : []);
}

export function memoryHeadline(memory: CockpitMemory | undefined, error: Error | undefined): string {
  if (error) return error instanceof ApiError && error.status === 503 ? "The link to Cockpit is off." : error instanceof ApiError && error.status === 502 ? "Cockpit does not answer." : "The notes can’t be read.";
  if (!memory) return "Asking Cockpit";
  const n = memory.inbox?.waiting.length ?? 0;
  if (n) return `${NUMBER[n] ?? n} ${n === 1 ? "note waits" : "notes wait"} for you.`;
  if (memory.inbox?.on) return "Nothing waits for you.";
  const kept = memory.notes?.filter(x => x.kind === "note").length;
  return kept === undefined ? "Cockpit did not give its notes." : kept ? `${things(kept, "note")} kept.` : "No notes yet.";
}

/** What to do about a page that could not be read, or null when the headline says it all. */
export function memoryTrouble(error: Error): string | null {
  if (!(error instanceof ApiError)) return registryError(error);
  if (error.status === 502) return null;
  if (error.status === 503) return "It is turned on in the settings file on your server.";
  if (error.status === 403 && error.message === "memory.read required") return "This sign-in may not read notes. Add memory.read to its grants in the settings file on your server, and restart.";
  return registryError(error);
}

/** Beads on the map: smaller when there are many, and an index is larger than its notes. */
export const beadSize = (kind: Note["kind"], of: number): number => {
  const size = of <= 40 ? 28 : of <= 120 ? 20 : 13;
  return kind === "index" ? Math.round(size * 1.7) : size;
};
/** Where a note stands on the map, in percent. The rim stays free, so no bead is cut. */
export const spot = (n: Pick<Note, "x" | "y">): { left: number; top: number } => ({ left: 6 + n.x * 88, top: 6 + n.y * 88 });
