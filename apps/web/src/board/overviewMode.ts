import { useState } from "react";

/** The Overview's one view switch: Summary (calm list), Processes (the shell table) or Map (orbit diagnostics). */
export type OverviewMode = "summary" | "processes" | "map";
export const OVERVIEW_MODES: ReadonlyArray<readonly [OverviewMode, string, string]> = [
  ["summary", "Summary", "What needs you, what is running, and the latest missions"],
  ["processes", "Processes", "Every mission as a process table with a command line"],
  ["map", "Map", "Execution field, routing decision, quota, waits and the full mission register"],
];
export const MODE_KEY = "agentic-os.overview-mode";
/** The two preferences this one replaced. Still read, so a returning browser keeps its view; never deleted. */
export const LEGACY_VIEW_KEY = "agentic-os.overview-view";
export const LEGACY_DIAGNOSTICS_KEY = "agentic-os.overview-diagnostics";

const isMode = (v: string | null): v is OverviewMode => v === "summary" || v === "processes" || v === "map";

/**
 * Per-browser preference only. Storage can be absent or throw (private mode, blocked site data).
 * Without a saved mode, the old toggles map across: Shell view -> Processes, open diagnostics -> Map.
 */
export function readOverviewMode(storage: Pick<Storage, "getItem"> | undefined = globalThis.localStorage): OverviewMode {
  try {
    const saved = storage?.getItem(MODE_KEY) ?? null;
    if (isMode(saved)) return saved;
    if (storage?.getItem(LEGACY_VIEW_KEY) === "shell") return "processes";
    if (storage?.getItem(LEGACY_DIAGNOSTICS_KEY) === "open") return "map";
  } catch {
    /* fall through to the calm default */
  }
  return "summary";
}

export function writeOverviewMode(mode: OverviewMode, storage: Pick<Storage, "setItem"> | undefined = globalThis.localStorage) {
  try {
    storage?.setItem(MODE_KEY, mode);
  } catch {
    /* the switch still works for this page */
  }
}

export function useOverviewMode() {
  const [mode, setMode] = useState<OverviewMode>(() => readOverviewMode());
  return [mode, (next: OverviewMode) => { writeOverviewMode(next); setMode(next); }] as const;
}
