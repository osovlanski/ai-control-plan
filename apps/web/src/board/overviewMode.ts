import { useState } from "react";

/** The Overview's one view switch: Orbit (the globe and one mission) or Processes (the shell table). */
export type OverviewMode = "orbit" | "processes";
export const OVERVIEW_MODES: ReadonlyArray<readonly [OverviewMode, string, string]> = [
  ["orbit", "Orbit", "What needs you, what is running, and one mission at a time"],
  ["processes", "Processes", "Every mission as a process table with a command line"],
];
export const MODE_KEY = "agentic-os.overview-mode";
/** The preference this one replaced. Still read, so a returning browser keeps its view; never deleted. */
export const LEGACY_VIEW_KEY = "agentic-os.overview-view";

/**
 * Per-browser preference only. Storage can be absent or throw (private mode, blocked site data).
 * Orbit took the place of Summary and Map, so a browser that saved one of those opens Orbit.
 */
export function readOverviewMode(storage: Pick<Storage, "getItem"> | undefined = globalThis.localStorage): OverviewMode {
  try {
    const saved = storage?.getItem(MODE_KEY) ?? null;
    if (saved ? saved === "processes" : storage?.getItem(LEGACY_VIEW_KEY) === "shell") return "processes";
  } catch {
    /* fall through to the default */
  }
  return "orbit";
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

/** Processes can show its table of numbers in place of the tubes. Per browser, like the view itself. */
export const NUMBERS_KEY = "agentic-os.processes-numbers";
export function useProcessNumbers() {
  const [numbers, setNumbers] = useState(() => {
    try { return localStorage.getItem(NUMBERS_KEY) === "1"; } catch { return false; }
  });
  return [numbers, () => {
    try { localStorage.setItem(NUMBERS_KEY, numbers ? "0" : "1"); } catch { /* it still holds for this page */ }
    setNumbers(!numbers);
  }] as const;
}

/** The selected mission's whole record, folded until asked for. Per browser, and for every mission once opened. */
export const RECORD_KEY = "agentic-os.mission-record";
export function useMissionRecord() {
  const [open, setOpen] = useState(() => {
    try { return localStorage.getItem(RECORD_KEY) === "1"; } catch { return false; }
  });
  return [open, (next: boolean) => {
    try { localStorage.setItem(RECORD_KEY, next ? "1" : "0"); } catch { /* it still holds for this page */ }
    setOpen(next);
  }] as const;
}

/** What Orbit has open under it, per browser: the full mission list, the selected mission's evidence. */
export type OverviewPanel = "missions" | "details";
export const PANELS_KEY = "agentic-os.overview-panels";
export function readOverviewPanels(storage: Pick<Storage, "getItem"> | undefined = globalThis.localStorage): OverviewPanel[] {
  try {
    return (storage?.getItem(PANELS_KEY) ?? "").split(",").filter((p): p is OverviewPanel => p === "missions" || p === "details");
  } catch {
    return [];
  }
}
export function useOverviewPanels() {
  const [panels, setPanels] = useState<OverviewPanel[]>(() => readOverviewPanels());
  return [panels, (panel: OverviewPanel) => {
    const next = panels.includes(panel) ? panels.filter(p => p !== panel) : [...panels, panel];
    try { localStorage.setItem(PANELS_KEY, next.join(",")); } catch { /* the panel still opens on this page */ }
    setPanels(next);
  }] as const;
}
