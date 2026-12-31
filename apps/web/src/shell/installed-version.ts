import { useEffect, useSyncExternalStore } from "react";
import { updateWords, type InstalledVersion, type VersionTone } from "@agent-plane/core";
import { api } from "../api.js";
import { timeText, whenWords } from "./day-clock.js";

/**
 * The version that runs on the plane (API 2.80). The rail, the account menu and Settings show the same one, so there is
 * one read for all of them: when the app opens, and again when the menu or Settings opens and the last one is not fresh.
 * It does not poll. A deploy brings the "New version" bar, and the reload it offers reads again.
 */
const FRESH_MS = 30_000;
/** `undefined` until the first answer, null when it could not be read or the plane has no such read. */
export type VersionRead = InstalledVersion | null | undefined;
let kept: VersionRead, readAt = 0, reading = false;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

export function readVersion(now = Date.now()): void {
  if (reading || (kept && now - readAt < FRESH_MS)) return;
  reading = true;
  // The last good answer stays: it still says what was installed.
  api.version().then((v) => { kept = v; readAt = Date.now(); }, () => { kept ??= null; }).finally(() => { reading = false; for (const l of listeners) l(); });
}

/** `active`: whether what shows it is on the screen. Each time that becomes true, a stale answer is read again. */
export function useInstalledVersion(active: boolean): VersionRead {
  const version = useSyncExternalStore(subscribe, () => kept, () => undefined);
  useEffect(() => { if (active) readVersion(); }, [active]);
  return version;
}

const DOT: Record<VersionTone, string> = { ok: "running", coming: "scheduled", "needs-you": "waiting", failed: "failed", off: "idle" };
const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Everything the site says about it, or null when there is nothing to say. */
export function versionView(v: VersionRead, now: number) {
  if (!v?.commit) return null;
  const update = updateWords(v, now, (iso) => whenWords(iso, now), timeText);
  const commit = v.commit.slice(0, 7);
  return {
    name: v.number === null ? commit : String(v.number),
    installed: v.installedAt ? `${v.timeFrom === "build" ? "Built" : "Installed"} ${whenWords(v.installedAt, now)}` : null,
    commit: v.number === null ? null : commit,
    checked: v.updates?.checkedAt && !v.updates.late ? `Checked ${whenWords(v.updates.checkedAt, now)}` : null,
    failed: v.updates?.state === "failed" && v.updates.failedAt ? capital(`tried ${whenWords(v.updates.failedAt, now)}`) : null,
    update, dot: update ? DOT[update.tone] : null,
    newest: v.newest, changes: v.updates?.changes ?? [], more: v.updates?.more ?? 0,
  };
}
export type VersionView = NonNullable<ReturnType<typeof versionView>>;
