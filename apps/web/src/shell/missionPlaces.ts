import { useEffect, useSyncExternalStore } from "react";
import type { MissionPlace, MissionPlacePatch } from "@agent-plane/core";
import { api, ApiError } from "../api.js";
import type { Mission } from "../board/execution.js";
import { refreshBoard } from "../board/useBoard.js";
import { EMPTY_PREFS, HISTORY_PREFS_EVENT, markSeen, readHistoryPrefs, setIds, writeHistoryPrefs, type HistoryPrefs } from "./historyPrefs.js";

/**
 * Where the missions sit in the list. The plane keeps it (API 2.79) and sends it with the task list, so every device
 * shows the same and nothing extra is read. What this browser kept from before is shown together with it until it was
 * brought over; the plane has confirmed a change before the browser's own copy of it goes.
 */

/** How long a change of our own wins over a list that was already on its way when it was saved. */
const SETTLE_MS = 8_000;
const held = new Map<string, { place: MissionPlace; until: number; by: number }>();
let saves = 0;
/** The change of each mission that was sent and not answered yet. */
const travelling = new Map<string, Promise<unknown>>();
/** The page is being left: what still waits for its turn is sent now, or it would never be. */
let leave = () => {}, leaving = Promise.resolve();
const stay = () => { leaving = new Promise(done => { leave = done; }); };
stay();
if (typeof window !== "undefined") window.addEventListener("pagehide", () => { leave(); stay(); });
/** Missions opened on this page, so that one opening is sent once, also when this browser keeps nothing. */
const opened = new Map<string, string>();
/** The returns from Later that were opened on this page. */
const greeted = new Set<string>();
/** The session may read the list and not change it: the first refused write says so. */
let locked = false;
let version = 0;
const listeners = new Set<() => void>();
const changed = () => { version++; for (const l of listeners) l(); };
const subscribe = (listener: () => void) => {
  const again = () => { version++; listener(); };
  listeners.add(listener);
  window.addEventListener("storage", again);
  window.addEventListener(HISTORY_PREFS_EVENT, again);
  return () => { listeners.delete(listener); window.removeEventListener("storage", again); window.removeEventListener(HISTORY_PREFS_EVENT, again); };
};

/** Test seam. */
export function resetPlaces() { held.clear(); opened.clear(); greeted.clear(); locked = false; changed(); }

const placeOf = (task: Pick<Mission, "id" | "place">, now: number): MissionPlace => {
  const own = held.get(task.id);
  return own && now < own.until ? own.place : task.place ?? {};
};

/** The plane's places and what this browser still keeps, as one list. */
export function joinPlaces(tasks: readonly Mission[], kept: HistoryPrefs, now = Date.now()): HistoryPrefs {
  const places = tasks.map(t => ({ id: t.id, ...placeOf(t, now) }));
  const by = (field: "pinnedAt" | "doneAt") => places.filter(p => p[field]).sort((a, b) => a[field]!.localeCompare(b[field]!)).map(p => p.id);
  const join = (own: readonly string[], there: string[]) => { const known = new Set(there); return [...own.filter(id => !known.has(id)), ...there]; };
  const seen = { ...kept.seen, ...Object.fromEntries(opened) };
  for (const p of places) if (p.seenAt && !(Date.parse(seen[p.id] ?? "") > Date.parse(p.seenAt))) seen[p.id] = p.seenAt;
  const at = (field: "laterUntil" | "backAt" | "doneAt") => Object.fromEntries(places.flatMap(p => p[field] ? [[p.id, p[field]!]] : []));
  const back = Object.fromEntries(Object.entries(at("backAt")).filter(([id, when]) => !greeted.has(`${id} ${when}`)));
  return { ...kept, later: at("laterUntil"), back, doneAt: at("doneAt"), pinned: join(kept.pinned, by("pinnedAt")), archived: join(kept.archived, by("doneAt")), seen };
}

/** Why a change was not saved, in words that follow "Not saved.". */
export const whyNot = (e: unknown) => e instanceof ApiError && e.status === 403 ? "This session can't change the list"
  : e instanceof ApiError && e.reason ? e.message.replace(/\.$/, "") : "The server can't be reached";

/**
 * Shows the change at once, sends it, and takes it back when it wasn't saved. Resolves to what went wrong, or null.
 * An answer that comes after a newer press on the same mission (Undo, then the same again) changes nothing on the page.
 */
async function save(tasks: readonly Mission[], ids: readonly string[], next: (place: MissionPlace, task?: Mission) => MissionPlace, send: () => Promise<Record<string, MissionPlace>>): Promise<string | null> {
  const by = ++saves, mine = (id: string) => held.get(id)?.by === by;
  for (const id of ids) {
    const task = tasks.find(t => t.id === id);
    held.set(id, { by, place: next(placeOf(task ?? { id }, Date.now()), task), until: Infinity });
  }
  changed();
  try {
    // One after the other: two presses on the same mission that travel together could be saved in the wrong order.
    const mySend = Promise.race([Promise.allSettled(ids.map(id => travelling.get(id))), leaving]).then(send);
    for (const id of ids) travelling.set(id, mySend);
    const places = await mySend.finally(() => { for (const id of ids) if (travelling.get(id) === mySend) travelling.delete(id); }), until = Date.now() + SETTLE_MS;
    for (const id of ids.filter(mine)) if (places[id]) held.set(id, { by, place: places[id], until }); else held.delete(id);
    changed();
    refreshBoard();
    return null;
  } catch (e) {
    for (const id of ids.filter(mine)) held.delete(id);
    if (e instanceof ApiError && e.status === 403) locked = true;
    changed();
    return whyNot(e);
  }
}

/** The same missions with what was just pressed here, for a count that must not wait for the next read of the list. */
export function usePlaced(tasks: readonly Mission[]): Mission[] {
  useSyncExternalStore(subscribe, () => version, () => 0);
  const now = Date.now();
  return tasks.map(t => held.has(t.id) ? { ...t, place: placeOf(t, now) } : t);
}

let cache: { workspace: string; version: number; prefs: HistoryPrefs } | null = null;
/** What this browser keeps, read again only after it changed. */
function keptPrefs(workspace: string): HistoryPrefs {
  if (cache?.workspace !== workspace || cache.version !== version) cache = { workspace, version, prefs: readHistoryPrefs(workspace) };
  return cache.prefs;
}

export interface MissionPlaces {
  prefs: HistoryPrefs;
  /** False once the plane refused a change for this session: pin and archive are hidden then. */
  writable: boolean;
  /** Both resolve to what went wrong, or null when the plane saved it. */
  pin: (id: string, on: boolean) => Promise<string | null>;
  archive: (ids: readonly string[], on: boolean) => Promise<string | null>;
  /** Until then, or null to bring it back now. A need that came up since the list was read is refused, so nothing new is put off unseen. */
  putOff: (id: string, until: string | null) => Promise<string | null>;
  see: (id: string, updatedAt: string) => void;
  update: (next: (current: HistoryPrefs) => HistoryPrefs) => void;
  /** What only this browser keeps, while it was not brought over and not declined. Null when there is nothing to offer. */
  offer: { pinned: number; archived: number } | null;
  bring: () => Promise<string | null>;
  decline: () => void;
}

export function useMissionPlaces(workspace: string | null, tasks: readonly Mission[]): MissionPlaces {
  useSyncExternalStore(subscribe, () => version, () => 0);
  const kept = workspace === null ? EMPTY_PREFS : keptPrefs(workspace);
  const now = Date.now();
  // A held place that ran out says nothing any more; the list has it by now.
  useEffect(() => { for (const [id, h] of held) if (h.until <= now) held.delete(id); });
  const write = (next: (current: HistoryPrefs) => HistoryPrefs) => {
    if (workspace !== null) { writeHistoryPrefs(workspace, next(readHistoryPrefs(workspace))); changed(); }
  };
  const known = new Map(tasks.map(t => [t.id, placeOf(t, now)]));
  const mine = (ids: readonly string[], field: "pinnedAt" | "doneAt") => ids.filter(id => known.has(id) && !known.get(id)![field]).length;
  const offer = { pinned: mine(kept.pinned, "pinnedAt"), archived: mine(kept.archived, "doneAt") };
  return {
    prefs: joinPlaces(tasks, kept, now),
    writable: !locked,
    update: write,
    pin: async (id, on) => {
      const failed = await save(tasks, [id], ({ pinnedAt: _old, ...rest }) => on ? { ...rest, pinnedAt: new Date().toISOString() } : rest,
        async () => ({ [id]: (await api.placeMission(id, { pinned: on })).place }));
      if (failed === null && kept.pinned.includes(id)) write(p => setIds(p, "pinned", [id], false));
      return failed;
    },
    archive: async (ids, on) => {
      const failed = await save(tasks, ids, ({ doneAt: _old, ...place }, task) => {
        if (!on) return place;
        const { laterUntil: _later, backAt: _back, ...rest } = place;
        return { ...rest, doneAt: new Date(Math.max(Date.now(), Date.parse(task?.updatedAt ?? "") || 0)).toISOString() };
      },
        async () => (await api.placeDone({ ids: [...ids], done: on })).places);
      if (failed === null && kept.archived.some(id => ids.includes(id))) write(p => setIds(p, "archived", ids, false));
      return failed;
    },
    putOff: (id, until) => {
      const patch: MissionPlacePatch = until ? { laterUntil: until, need: tasks.find(t => t.id === id)?.need ?? null } : { laterUntil: null };
      return save(tasks, [id], ({ laterUntil: _old, ...place }) => {
        if (!until) return place;
        const { doneAt: _done, backAt: _back, ...rest } = place;
        return { ...rest, laterUntil: until };
      }, async () => ({ [id]: (await api.placeMission(id, patch)).place }));
    },
    // Kept here first, so the dot leaves at once also when the plane can't be reached; the plane keeps the later time.
    see: (id, updatedAt) => {
      const back = known.get(id)?.backAt;
      if (opened.get(id) === updatedAt && !(back && !greeted.has(`${id} ${back}`))) return;
      if (back) greeted.add(`${id} ${back}`);
      opened.set(id, updatedAt);
      write(p => markSeen(p, id, updatedAt));
      if (!locked) void api.placeMission(id, { seenAt: updatedAt }).catch((e: unknown) => { if (e instanceof ApiError && e.status === 403) { locked = true; changed(); } });
    },
    offer: workspace !== null && !locked && !kept.asked && offer.pinned + offer.archived > 0 ? offer : null,
    bring: async () => {
      try {
        await api.bringPlaces({ pinned: kept.pinned, done: kept.archived, seen: kept.seen });
      } catch (e) {
        if (e instanceof ApiError && e.status === 403) { locked = true; changed(); }
        return whyNot(e);
      }
      write(p => ({ ...p, asked: true, pinned: p.pinned.filter(id => !kept.pinned.includes(id)), archived: p.archived.filter(id => !kept.archived.includes(id)) }));
      refreshBoard();
      return null;
    },
    decline: () => write(p => ({ ...p, asked: true })),
  };
}
