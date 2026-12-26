import { useEffect, useState, useSyncExternalStore } from "react";

/** The Missions home, or a page with something open in it: a conversation, Ideas or Scheduled. */
export type HistoryPlace = "home" | "work";
type Kept = Record<HistoryPlace, boolean>;

/** Per browser, like the pins. Calm by default: closed on the home, beside an open mission as it always was. */
export const HISTORY_PANEL_KEY = "agentic-os.mission-history-panel.v1";
export const DEFAULT_PANEL: Kept = { home: false, work: true };
/** The width under which the history is a sheet over the page: the same line the styles use. */
const PHONE = "(max-width: 760px)";

export function readPanel(storage?: Pick<Storage, "getItem">): Kept {
  try {
    const raw = JSON.parse((storage ?? globalThis.localStorage)?.getItem(HISTORY_PANEL_KEY) ?? "null") as Partial<Record<HistoryPlace, unknown>> | null;
    const pick = (place: HistoryPlace) => typeof raw?.[place] === "boolean" ? raw[place] as boolean : DEFAULT_PANEL[place];
    return { home: pick("home"), work: pick("work") };
  } catch {
    return DEFAULT_PANEL;
  }
}

const media = () => typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia(PHONE) : null;
const onMedia = (listener: () => void) => {
  const query = media();
  query?.addEventListener("change", listener);
  return () => query?.removeEventListener("change", listener);
};

/** At the width where the history becomes a sheet and pages become one column. */
export const usePhone = () => useSyncExternalStore(onMedia, () => media()?.matches ?? false, () => false);

/**
 * Whether the history is open. On a wide screen it stays the way you left it, for the home and for an open
 * mission apart. On a phone it is a sheet that starts closed on every page and closes when you go somewhere.
 */
export function useHistoryPanel(place: HistoryPlace, routeKey: string) {
  const [kept, setKept] = useState(() => readPanel());
  const [sheet, setSheet] = useState(false);
  const phone = usePhone();
  useEffect(() => setSheet(false), [routeKey, phone]);
  const setOpen = (open: boolean) => {
    if (phone) { setSheet(open); return; }
    const next = { ...kept, [place]: open };
    setKept(next);
    try { globalThis.localStorage?.setItem(HISTORY_PANEL_KEY, JSON.stringify(next)); } catch { /* it still holds for this page */ }
  };
  return { open: phone ? sheet : kept[place], phone, setOpen };
}
