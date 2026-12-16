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

export interface HistoryPrefs { pinned: string[]; archived: string[] }
export const EMPTY_PREFS: HistoryPrefs = { pinned: [], archived: [] };

export const historyPrefsKey = (workspace: string) => `${HISTORY_PREFS_PREFIX}${workspace || "default"}`;

const ids = (value: unknown): string[] =>
  Array.isArray(value) ? [...new Set(value.filter((v): v is string => typeof v === "string" && v.length > 0))].slice(-HISTORY_PREFS_CAP) : [];

/** Storage can be absent or throw (private mode, blocked site data); a bad value reads as empty. */
export function readHistoryPrefs(workspace: string, storage?: Pick<Storage, "getItem">): HistoryPrefs {
  try {
    const raw = (storage ?? globalThis.localStorage)?.getItem(historyPrefsKey(workspace));
    if (!raw) return EMPTY_PREFS;
    const parsed = JSON.parse(raw) as Partial<Record<keyof HistoryPrefs, unknown>>;
    return { pinned: ids(parsed?.pinned), archived: ids(parsed?.archived) };
  } catch {
    return EMPTY_PREFS;
  }
}

export function writeHistoryPrefs(workspace: string, prefs: HistoryPrefs, storage?: Pick<Storage, "setItem">) {
  try {
    (storage ?? globalThis.localStorage)?.setItem(historyPrefsKey(workspace), JSON.stringify({ pinned: ids(prefs.pinned), archived: ids(prefs.archived) }));
  } catch {
    /* the change still holds for this page */
  }
}

/** Add or remove ids from one list. Adding moves an id to the newest end, so the cap drops the oldest. */
export function setIds(prefs: HistoryPrefs, list: keyof HistoryPrefs, change: readonly string[], on: boolean): HistoryPrefs {
  const drop = new Set(change);
  const kept = prefs[list].filter(id => !drop.has(id));
  return { ...prefs, [list]: on ? [...kept, ...change].slice(-HISTORY_PREFS_CAP) : kept };
}

/**
 * A mission that never started: still CREATED (the plane never routed it) with no active wait, so
 * nothing is scheduled to pick it up. Read from the plane's own state and wait, not guessed.
 */
export function neverStarted(task: Pick<Mission, "state" | "wait">): boolean {
  return task.state === "CREATED" && task.wait?.state !== "active";
}

export type HistoryGroupKey = "pinned" | OverviewGroup | "archived";
export const HISTORY_GROUP_LABELS: Record<HistoryGroupKey, string> = {
  "pinned": "Pinned", "needs-you": "Needs you", "running": "Running", "other": "Other", "archived": "Archived",
};
const ORDER: readonly HistoryGroupKey[] = ["pinned", "needs-you", "running", "other", "archived"];

export interface HistoryRow { task: Mission; group: OverviewGroup; pinned: boolean; archived: boolean }
export interface HistoryView {
  groups: Array<{ key: HistoryGroupKey; rows: HistoryRow[] }>;
  archivedCount: number;
  /** Rows the bulk action would hide: never started or cancelled, not pinned, not already archived. */
  cleanup: string[];
}

/**
 * Group the board's missions for the rail. Attention wins over preference: a pinned mission that
 * needs you stays in Needs you, and archive only hides missions in Other (finished, cancelled or
 * not started), so a mission that is running or waiting on you is never hidden.
 */
export function historyView(tasks: readonly Mission[], prefs: HistoryPrefs, showArchived: boolean): HistoryView {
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
    buckets.get(row.pinned && group !== "needs-you" ? "pinned" : group)!.push(row);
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
    setPrefs(readHistoryPrefs(workspace));
    // Another tab of the same browser changed the list: follow it.
    const onStorage = (event: StorageEvent) => {
      if (event.key === historyPrefsKey(workspace)) setPrefs(readHistoryPrefs(workspace));
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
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
