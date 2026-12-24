import { useCallback, useEffect, useState } from "react";
import { overviewGroup, type Mission, type OverviewGroup } from "../board/execution.js";

/**
 * Pin and archive for the Missions history rail.
 *
 * Per-browser preference only: the plane has no pin, archive or title field on a task, so nothing
 * here is sent to it and another browser or phone keeps its own list. Keyed per workspace so two
 * planes opened from one browser do not share a list. Archive only hides a row; it never cancels,
 * deletes or changes a mission.
 */
export const HISTORY_PREFS_PREFIX = "agentic-os.mission-history.v1:";
/** Each list keeps the newest ids; an id past the cap is dropped, which only un-pins or un-hides it. */
export const HISTORY_PREFS_CAP = 1000;

/**
 * `seen` maps a mission id to the plane's `updatedAt` of that mission when it was last opened here.
 * `since` is the newest `updatedAt` on the first task list this browser read for the workspace: a
 * mission that finished before then is not announced as unseen, so a first visit does not light up
 * the whole history. Absent until that first read. Both are plane times, never this browser's clock,
 * so a phone with a skewed clock compares like with like.
 */
export interface HistoryPrefs { pinned: string[]; archived: string[]; seen: Record<string, string>; since?: string }
export const EMPTY_PREFS: HistoryPrefs = { pinned: [], archived: [], seen: {} };
/** Same-tab change notice: the `storage` event only reaches other tabs. */
export const HISTORY_PREFS_EVENT = "agentic-os.mission-history.changed";

export const historyPrefsKey = (workspace: string) => `${HISTORY_PREFS_PREFIX}${workspace || "default"}`;

const ids = (value: unknown): string[] =>
  Array.isArray(value) ? [...new Set(value.filter((v): v is string => typeof v === "string" && v.length > 0))].slice(-HISTORY_PREFS_CAP) : [];

const seenMap = (value: unknown): Record<string, string> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const entries = Object.entries(value as Record<string, unknown>)
    .filter((e): e is [string, string] => e[0].length > 0 && typeof e[1] === "string" && Number.isFinite(Date.parse(e[1])));
  return Object.fromEntries(entries.slice(-HISTORY_PREFS_CAP));
};
const isoOrUndefined = (value: unknown) => typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : undefined;

/** Storage can be absent or throw (private mode, blocked site data); a bad value reads as empty. */
export function readHistoryPrefs(workspace: string, storage?: Pick<Storage, "getItem">): HistoryPrefs {
  try {
    const raw = (storage ?? globalThis.localStorage)?.getItem(historyPrefsKey(workspace));
    if (!raw) return EMPTY_PREFS;
    const parsed = JSON.parse(raw) as Partial<Record<keyof HistoryPrefs, unknown>>;
    return { pinned: ids(parsed?.pinned), archived: ids(parsed?.archived), seen: seenMap(parsed?.seen), since: isoOrUndefined(parsed?.since) };
  } catch {
    return EMPTY_PREFS;
  }
}

export function writeHistoryPrefs(workspace: string, prefs: HistoryPrefs, storage?: Pick<Storage, "setItem">) {
  try {
    (storage ?? globalThis.localStorage)?.setItem(historyPrefsKey(workspace), JSON.stringify({
      pinned: ids(prefs.pinned), archived: ids(prefs.archived), seen: seenMap(prefs.seen), since: isoOrUndefined(prefs.since),
    }));
    // Other views of the same tab (the rail count) follow; deferred so it never fires inside a render.
    if (typeof window !== "undefined") queueMicrotask(() => window.dispatchEvent(new Event(HISTORY_PREFS_EVENT)));
  } catch {
    /* the change still holds for this page */
  }
}

/** Add or remove ids from one list. Adding moves an id to the newest end, so the cap drops the oldest. */
export function setIds(prefs: HistoryPrefs, list: "pinned" | "archived", change: readonly string[], on: boolean): HistoryPrefs {
  const drop = new Set(change);
  const kept = prefs[list].filter(id => !drop.has(id));
  return { ...prefs, [list]: on ? [...kept, ...change].slice(-HISTORY_PREFS_CAP) : kept };
}

/** The baseline for a first read: the newest plane update on the list, or the epoch when it is empty. */
export function baselineSince(tasks: readonly Pick<Mission, "updatedAt">[]): string {
  const times = tasks.map(t => Date.parse(t.updatedAt)).filter(Number.isFinite);
  return new Date(times.length ? Math.max(...times) : 0).toISOString();
}

/** Record that a mission was opened when the plane last updated it (`at`, a plane time). Re-opening moves it to the newest end, so the cap drops the oldest. */
export function markSeen(prefs: HistoryPrefs, id: string, at: string): HistoryPrefs {
  const { [id]: _old, ...rest } = prefs.seen;
  return { ...prefs, seen: { ...rest, [id]: at } };
}

const TERMINAL = new Set(["COMPLETED", "FAILED", "CANCELLED"]);

/**
 * Finished, not opened yet: a terminal mission whose last update is after the time it was last opened
 * here (or that was never opened and finished after this browser first read the list). Information
 * only: it is not a needs-you state, never reaches the notifier, and uses only the task list the web
 * already reads. Empty until the first read has set `since`.
 */
export function unseenFinished<T extends Pick<Mission, "id" | "state" | "updatedAt">>(tasks: readonly T[], prefs: HistoryPrefs): T[] {
  if (!prefs.since) return [];
  const since = Date.parse(prefs.since);
  return tasks.filter(t => {
    if (!TERMINAL.has(t.state)) return false;
    const updated = Date.parse(t.updatedAt);
    if (!Number.isFinite(updated)) return false;
    const seen = prefs.seen[t.id];
    return seen ? updated > Date.parse(seen) : updated > since;
  });
}

/**
 * A mission that never started: still CREATED (the plane never routed it) with no active wait, so
 * nothing is scheduled to pick it up. Read from the plane's own state and wait, not guessed.
 */
export function neverStarted(task: Pick<Mission, "state" | "wait">): boolean {
  return task.state === "CREATED" && task.wait?.state !== "active";
}

/** Settled missions are listed by day, and the ones that never started apart: "Other" said neither. */
export type HistoryGroupKey = "pinned" | Exclude<OverviewGroup, "other"> | "today" | "yesterday" | "earlier" | "never-started" | "archived";
export const HISTORY_GROUP_LABELS: Record<HistoryGroupKey, string> = {
  "pinned": "Pinned", "needs-you": "Needs you", "running": "Running", "today": "Today", "yesterday": "Yesterday",
  "earlier": "Earlier", "never-started": "Never started", "archived": "Archived",
};
const ORDER: readonly HistoryGroupKey[] = ["pinned", "needs-you", "running", "today", "yesterday", "earlier", "never-started", "archived"];

/** The day group of a settled mission, by its last update in this browser's time zone. */
export function settledGroup(task: Pick<Mission, "state" | "wait" | "updatedAt">, now: Date): HistoryGroupKey {
  if (neverStarted(task)) return "never-started";
  const at = Date.parse(task.updatedAt), today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  // A plane clock ahead of this browser's still means today, not a day that has not come.
  if (at >= today) return "today";
  return at >= new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).getTime() ? "yesterday" : "earlier";
}

export interface HistoryRow { task: Mission; group: OverviewGroup; pinned: boolean; archived: boolean }
export interface HistoryView {
  groups: Array<{ key: HistoryGroupKey; rows: HistoryRow[] }>;
  archivedCount: number;
  /** Rows the bulk action would hide: never started or cancelled, not pinned, not already archived. */
  cleanup: string[];
}

/**
 * Group the board's missions for the rail. Attention wins over preference: a pinned mission that
 * needs you stays in Needs you, and archive only hides settled missions (finished, cancelled or
 * not started), so a mission that is running or waiting on you is never hidden.
 */
export function historyView(tasks: readonly Mission[], prefs: HistoryPrefs, showArchived: boolean, now = new Date()): HistoryView {
  const pinned = new Set(prefs.pinned), archived = new Set(prefs.archived);
  const buckets = new Map<HistoryGroupKey, HistoryRow[]>(ORDER.map(k => [k, []]));
  const cleanup: string[] = [];
  let archivedCount = 0;
  for (const task of tasks) {
    const group = overviewGroup(task);
    const row: HistoryRow = { task, group, pinned: pinned.has(task.id), archived: group === "other" && archived.has(task.id) };
    if (row.archived) {
      archivedCount++;
      if (showArchived) buckets.get("archived")!.push(row);
      continue;
    }
    if (group === "other" && !row.pinned && (neverStarted(task) || task.state === "CANCELLED")) cleanup.push(task.id);
    buckets.get(row.pinned && group !== "needs-you" ? "pinned" : group === "other" ? settledGroup(task, now) : group)!.push(row);
  }
  // Pinned keeps the order the user pinned in, newest pin first.
  const rank = new Map(prefs.pinned.map((id, i) => [id, i]));
  buckets.get("pinned")!.sort((a, b) => (rank.get(b.task.id) ?? 0) - (rank.get(a.task.id) ?? 0));
  return { groups: ORDER.map(key => ({ key, rows: buckets.get(key)! })).filter(g => g.rows.length > 0), archivedCount, cleanup };
}

/** The rail's preferences for one workspace; `null` until the workspace name is known. */
export function useHistoryPrefs(workspace: string | null) {
  const [prefs, setPrefs] = useState<HistoryPrefs>(EMPTY_PREFS);
  useEffect(() => {
    if (workspace === null) return;
    const first = readHistoryPrefs(workspace);
    setPrefs(first);
    // Another tab or another view of this tab changed the list: follow it.
    const reload = () => setPrefs(readHistoryPrefs(workspace));
    const onStorage = (event: StorageEvent) => { if (event.key === historyPrefsKey(workspace)) reload(); };
    window.addEventListener("storage", onStorage);
    window.addEventListener(HISTORY_PREFS_EVENT, reload);
    return () => { window.removeEventListener("storage", onStorage); window.removeEventListener(HISTORY_PREFS_EVENT, reload); };
  }, [workspace]);
  const update = useCallback((next: (current: HistoryPrefs) => HistoryPrefs) => {
    if (workspace === null) return;
    setPrefs(current => {
      const value = next(current);
      writeHistoryPrefs(workspace, value);
      return value;
    });
  }, [workspace]);
  return [prefs, update] as const;
}

/**
 * Sets the baseline once per workspace, from the first good task read. `loaded` is false while the
 * list is loading or failed, so an empty placeholder never becomes the baseline.
 */
export function useSeenBaseline(workspace: string | null, loaded: boolean, tasks: readonly Pick<Mission, "updatedAt">[],
  prefs: HistoryPrefs, update: (next: (current: HistoryPrefs) => HistoryPrefs) => void) {
  const missing = !prefs.since;
  useEffect(() => {
    if (workspace === null || !loaded || !missing) return;
    update(p => p.since ? p : { ...p, since: baselineSince(tasks) });
  }, [workspace, loaded, missing]);
}
