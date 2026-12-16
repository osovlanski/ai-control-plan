import { useEffect, useSyncExternalStore } from "react";
import { api, isRateLimited, type Assistant } from "../api.js";
import { onAuthExpired } from "../auth.js";
import { executionRead, type Mission } from "./execution.js";
import { POLL_MS, startPolling, type Poller } from "./poll.js";

type Cooldown = { assistantId: string; reason: string; until: string };

export interface Board {
  tasks: Mission[];
  assistants: Assistant[];
  cooldowns: Cooldown[];
  error: string | null;
  loading: boolean;
  unavailable: string[];
}

/** Provider discovery and cooldowns change rarely: they are read on every other board cycle. */
const SLOW_EVERY = 2;

const EMPTY: Board = { tasks: [], assistants: [], cooldowns: [], error: null, loading: true, unavailable: [] };

/*
 * One read cycle, shared. Every view that calls `useBoard()` (the top-bar badge, Missions, the
 * Overview views, Spotlight) subscribes to the same cycle, so the plane sees one /api/tasks read
 * every 4 s however many views are mounted. This is still the single read of kernel state: it holds
 * the last answer the plane gave, computes nothing, and is dropped when the session expires. The
 * last good task list survives a failed read and a navigation, so a 429 never blanks a view.
 */
let board: Board = EMPTY;
let cycle = 0;
/** What the last provider/cooldown read could not get; carried over the cycles that skip it. */
let slowMissing: string[] = [];
let poller: Poller | null = null;
const listeners = new Set<() => void>();

function publish(next: Board) {
  board = next;
  for (const l of listeners) l();
}

async function load() {
  const slow = cycle++ % SLOW_EVERY === 0 || board.loading;
  const [rows, a, c] = await Promise.allSettled([
    api.tasks(),
    slow ? api.assistants() : Promise.resolve(board.assistants),
    slow ? api.cooldowns() : Promise.resolve(board.cooldowns),
  ]);
  if (!poller) return;
  // A slow read refused with 429 keeps the last good list and says so. Any other failure shows
  // nothing, as before: a missing read is not evidence of availability.
  const kept = (r: PromiseSettledResult<unknown>, last: unknown[]) => r.status === "rejected" && isRateLimited(r.reason) && last.length > 0;
  const keepAssistants = kept(a, board.assistants);
  const keepCooldowns = kept(c, board.cooldowns);
  if (slow) slowMissing = [
    a.status === "rejected" ? (keepAssistants ? "Provider discovery (showing the last read)" : "Provider discovery") : "",
    c.status === "rejected" ? (keepCooldowns ? "Cooldowns (showing the last read)" : "Cooldowns") : "",
  ].filter(Boolean);
  const missing = [...slowMissing];
  let tasks = board.tasks;
  let error: string | null = null;
  if (rows.status === "fulfilled") {
    const missions: Mission[] = [...rows.value];
    // Read only RUNNING missions, in bounded batches. This existing endpoint
    // includes effective session states and all parallel runs, not just the last.
    const active = missions.filter(t => t.state === "RUNNING");
    for (let i = 0; i < active.length && poller; i += 6) {
      const batch = active.slice(i, i + 6);
      const details = await Promise.allSettled(batch.map(async t => {
        const [detail, sessions] = await Promise.all([api.task(t.id), api.sessions(t.id)]);
        return executionRead(detail, sessions);
      }));
      details.forEach((result, j) => {
        const id = batch[j]!.id;
        if (result.status === "fulfilled") batch[j]!.execution = result.value;
        else {
          // Keep the last execution read of this mission through a refused read rather than reset it.
          const last = board.tasks.find(t => t.id === id)?.execution;
          batch[j]!.execution = last ?? { awaitingApproval: false, assistants: [], verified: false };
          missing.push(isRateLimited(result.reason) && last ? `Execution / approval state for ${id} (showing the last read)` : `Execution / approval state for ${id}`);
        }
      });
    }
    tasks = missions;
  } else {
    error = isRateLimited(rows.reason)
      ? "The plane is limiting reads; showing the last successful read and retrying shortly"
      : (rows.reason as Error).message;
  }
  if (!poller) return;
  publish({
    tasks,
    assistants: a.status === "fulfilled" ? a.value : keepAssistants ? board.assistants : [],
    cooldowns: c.status === "fulfilled" ? c.value : keepCooldowns ? board.cooldowns : [],
    error,
    loading: false,
    unavailable: missing,
  });
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (!poller) poller = startPolling(load, POLL_MS);
  return () => {
    listeners.delete(listener);
    if (!listeners.size && poller) { poller.stop(); poller = null; }
  };
}

/** Read the board again now (after a command). Shared: one read however many views ask. */
export function refreshBoard() { poller?.now(); }

/** Test seam, and the reset on session expiry: the next subscriber starts from nothing. */
export function resetBoard() {
  poller?.stop();
  poller = null;
  cycle = 0;
  slowMissing = [];
  board = EMPTY;
  for (const l of listeners) l();
  if (listeners.size) poller = startPolling(load, POLL_MS);
}

if (typeof window !== "undefined") onAuthExpired(resetBoard);

const idle = () => () => {};
const emptyBoard = () => EMPTY;
const currentBoard = () => board;

/**
 * Board data: tasks + the provider constellation, refreshed every 4 s while any view shows it and
 * the tab is visible. `revision` asks for a read now; `active: false` reads nothing and returns the
 * empty, loading board.
 */
export function useBoard(revision: number, active: boolean): Board {
  const value = useSyncExternalStore(active ? subscribe : idle, active ? currentBoard : emptyBoard, emptyBoard);
  useEffect(() => { if (active && revision > 0) refreshBoard(); }, [revision, active]);
  return value;
}
