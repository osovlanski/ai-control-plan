import { useSyncExternalStore } from "react";

/** The colour themes of styles/themes.css, plus "device", which follows the light or dark setting. */
export const THEMES = [
  { key: "abyss", label: "Abyss", background: "#06191e" },
  { key: "ember", label: "Ember", background: "#28100e" },
  { key: "dawn", label: "Dawn", background: "#f2e4ea" },
  { key: "mist", label: "Mist", background: "#dcebe7" },
] as const;
export type ThemeKey = typeof THEMES[number]["key"];
export type ThemeChoice = "device" | ThemeKey;
export const THEME_KEY = "agentic-os.theme";
const LIGHT = "(prefers-color-scheme: light)";

const isTheme = (v: string | null): v is ThemeKey => THEMES.some(t => t.key === v);

/** Per-browser preference only. Storage can be absent or throw (private mode, blocked site data). */
export function readTheme(storage: Pick<Storage, "getItem"> | undefined = globalThis.localStorage): ThemeChoice {
  try {
    const saved = storage?.getItem(THEME_KEY) ?? null;
    if (isTheme(saved)) return saved;
  } catch {
    /* fall through to the device's setting */
  }
  return "device";
}

export function resolveTheme(choice: ThemeChoice, light: boolean): ThemeKey {
  return choice === "device" ? (light ? "mist" : "abyss") : choice;
}

let choice: ThemeChoice = "device";
const listeners = new Set<() => void>();

function apply() {
  const theme = resolveTheme(choice, window.matchMedia(LIGHT).matches);
  document.documentElement.dataset.theme = theme;
  // The browser and phone chrome around the app takes the page's own background.
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", THEMES.find(t => t.key === theme)!.background);
  for (const listener of listeners) listener();
}

/**
 * Called once at start. index.html already set the theme before the first paint, with the same rule
 * (theme.test.ts holds the two together); this keeps it right when the device or another tab changes it.
 */
export function startTheme() {
  choice = readTheme();
  apply();
  window.matchMedia(LIGHT).addEventListener("change", apply);
  window.addEventListener("storage", event => {
    if (event.key !== THEME_KEY && event.key !== null) return;
    choice = readTheme();
    apply();
  });
}

export function setTheme(next: ThemeChoice) {
  choice = next;
  try {
    globalThis.localStorage?.setItem(THEME_KEY, next);
  } catch {
    /* the choice still holds for this page */
  }
  apply();
}

const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export function useTheme(): ThemeChoice {
  return useSyncExternalStore(subscribe, () => choice, () => "device");
}
