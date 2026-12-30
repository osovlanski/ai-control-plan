import { useEffect } from "react";
import { pausedLine } from "../orbital.js";
import { overviewGroup, type Mission, type OverviewGroup } from "../board/execution.js";

/**
 * What one browser keeps about the Missions list, and the rules that sort the list.
 *
 * Since API 2.79 the plane keeps pins, the archive and what was opened (`missionPlaces.ts`). A browser that had its own
 * from before keeps them here until they were brought over, and it always keeps `since`. Keyed per workspace so two
 * planes opened from one browser do not share a list. Archive only hides a row; it never cancels, deletes or changes a
 * mission.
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
export interface HistoryPrefs { pinned: string[]; archived: string[]; seen: Record<string, string>; since?: string; /** The offer to bring these over was answered. */ asked?: true;
  /** From the plane alone, never kept here: until when a mission is put off, when it came back by itself, and when it was marked done. */
  later?: Record<string, string>; back?: Record<string, string>; doneAt?: Record<string, string> }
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
    return { pinned: ids(parsed?.pinned), archived: ids(parsed?.archived), seen: seenMap(parsed?.seen), since: isoOrUndefined(parsed?.since), ...(parsed?.asked === true ? { asked: true as const } : {}) };
  } catch {
    return EMPTY_PREFS;
  }
}

export function writeHistoryPrefs(workspace: string, prefs: HistoryPrefs, storage?: Pick<Storage, "setItem">) {
  try {
    (storage ?? globalThis.localStorage)?.setItem(historyPrefsKey(workspace), JSON.stringify({
      pinned: ids(prefs.pinned), archived: ids(prefs.archived), seen: seenMap(prefs.seen), since: isoOrUndefined(prefs.since), asked: prefs.asked,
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
 * Finished, not opened yet, and neither put off nor marked done since. One that came back from Later counts again. A terminal mission whose last update is after the time it was last opened
 * here (or that was never opened and finished after this browser first read the list). Information
 * only: it is not a needs-you state, never reaches the notifier, and uses only the task list the web
 * already reads. Empty until the first read has set `since`.
 */
export function unseenFinished<T extends Pick<Mission, "id" | "state" | "updatedAt">>(tasks: readonly T[], prefs: HistoryPrefs): T[] {
  if (!prefs.since) return [];
  const since = Date.parse(prefs.since);
  return tasks.filter(t => {
    if (!TERMINAL.has(t.state)) return false;
    if (prefs.later?.[t.id]) return false;
    if (prefs.back?.[t.id]) return true;
    const updated = Date.parse(t.updatedAt);
    if (Date.parse(prefs.doneAt?.[t.id] ?? "") >= updated) return false;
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
export type HistoryGroupKey = "pinned" | Exclude<OverviewGroup, "other"> | "paused" | "today" | "yesterday" | "earlier" | "never-started" | "later" | "archived";
export const HISTORY_GROUP_LABELS: Record<HistoryGroupKey, string> = {
  "pinned": "Pinned", "needs-you": "Needs you", "running": "Running", "paused": "Paused", "today": "Today", "yesterday": "Yesterday",
  "earlier": "Earlier", "never-started": "Never started", "later": "Later", "archived": "Done",
};
const ORDER: readonly HistoryGroupKey[] = ["pinned", "needs-you", "running", "paused", "today", "yesterday", "earlier", "never-started", "later", "archived"];

/** The day group of a settled mission, by its last update in this browser's time zone. */
export function settledGroup(task: Pick<Mission, "state" | "wait" | "updatedAt">, now: Date): HistoryGroupKey {
  if (neverStarted(task)) return "never-started";
  const at = Date.parse(task.updatedAt), today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  // A plane clock ahead of this browser's still means today, not a day that has not come.
  if (at >= today) return "today";
  return at >= new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).getTime() ? "yesterday" : "earlier";
}

export interface HistoryRow { task: Mission; group: OverviewGroup; pinned: boolean; archived: boolean; /** Put off until then. */ later?: string }
export interface HistoryView {
  groups: Array<{ key: HistoryGroupKey; rows: HistoryRow[] }>;
  archivedCount: number;
}

/**
 * Group the board's missions for the rail. Attention wins over preference: a pinned mission that
 * needs you stays in Needs you, and archive only hides settled missions (finished, cancelled or
 * not started), so a mission that is running or waiting on you is never hidden. With `inArchive` the
 * list is the archive and nothing else. What was put off waits in Later whatever its state: only the plane brings it back.
 */
export function historyView(tasks: readonly Mission[], prefs: HistoryPrefs, inArchive: boolean, now = new Date()): HistoryView {
  const pinned = new Set(prefs.pinned), archived = new Set(prefs.archived);
  const buckets = new Map<HistoryGroupKey, HistoryRow[]>(ORDER.map(k => [k, []]));
  let archivedCount = 0;
  for (const task of tasks) {
    const group = overviewGroup(task);
    const row: HistoryRow = { task, group, pinned: pinned.has(task.id), archived: group === "other" && archived.has(task.id) };
    if (row.archived) archivedCount++;
    if (row.archived !== inArchive) continue;
    const later = prefs.later?.[task.id];
    if (later && !inArchive) { buckets.get("later")!.push({ ...row, later }); continue; }
    if (inArchive) { buckets.get("archived")!.push(row); continue; }
    buckets.get(row.pinned && group !== "needs-you" ? "pinned" : group !== "other" ? group : pausedLine(task, now) ? "paused" : settledGroup(prefs.back?.[task.id] ? { ...task, updatedAt: prefs.back[task.id]! } : task, now))!.push(row);
  }
  // Pinned keeps the order the user pinned in, newest pin first.
  const rank = new Map(prefs.pinned.map((id, i) => [id, i]));
  buckets.get("pinned")!.sort((a, b) => (rank.get(b.task.id) ?? 0) - (rank.get(a.task.id) ?? 0));
  buckets.get("later")!.sort((a, b) => a.later!.localeCompare(b.later!));
  return { groups: ORDER.map(key => ({ key, rows: buckets.get(key)! })).filter(g => g.rows.length > 0), archivedCount };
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
