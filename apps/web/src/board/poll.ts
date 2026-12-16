import { readGateRemaining } from "../read-budget.js";

/** The board's cadence: the one shared read of tasks runs this often while a view shows it. */
export const POLL_MS = 4000;
/** A spread added after a 429's wait, so every poller does not fire in the same instant. */
const REOPEN_SPREAD_MS = 1500;

export interface Poller {
  /** Read now (a revision bump, a stream hint). A read already in flight runs once more after it. */
  now(): void;
  stop(): void;
}

const hidden = () => typeof document !== "undefined" && document.visibilityState === "hidden";

/**
 * Runs `load` now (or after `firstIn` ms), then again `every` ms after each read settles. While the tab is hidden nothing
 * is read; showing it reads at once. While the read budget's 429 gate is closed the next read waits
 * for it to open. `load` handles its own errors and keeps its last good data; a thrown error only
 * reschedules.
 */
export function startPolling(load: () => Promise<void>, every: number | (() => number), opts: { firstIn?: number } = {}): Poller {
  let stopped = false;
  let inFlight = false;
  let again = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const delay = () => {
    const base = typeof every === "number" ? every : every();
    const gate = readGateRemaining();
    return gate > 0 ? Math.max(base, gate + Math.round(Math.random() * REOPEN_SPREAD_MS)) : base;
  };
  const schedule = (ms: number) => {
    clearTimeout(timer);
    timer = undefined;
    if (stopped || hidden()) return; // `visibilitychange` restarts it
    timer = setTimeout(run, ms);
  };
  async function run() {
    if (stopped) return;
    if (hidden()) { clearTimeout(timer); timer = undefined; return; }
    if (inFlight) { again = true; return; }
    inFlight = true;
    clearTimeout(timer);
    timer = undefined;
    try { await load(); } catch { /* the load keeps its last good state */ }
    finally {
      inFlight = false;
      if (again) { again = false; schedule(Math.max(150, readGateRemaining())); }
      else schedule(delay());
    }
  }
  const onVisibility = () => {
    if (stopped) return;
    if (hidden()) { clearTimeout(timer); timer = undefined; }
    else if (!inFlight) schedule(readGateRemaining());
  };
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility);
  if (opts.firstIn && opts.firstIn > 0) schedule(opts.firstIn);
  else void run();
  return {
    now: () => { void run(); },
    stop: () => {
      stopped = true;
      clearTimeout(timer);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility);
    },
  };
}
