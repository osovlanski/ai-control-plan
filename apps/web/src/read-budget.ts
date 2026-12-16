/**
 * The browser's side of the plane's read budget.
 *
 * On the private Web link the plane allows `readsPerMinutePerSession` GETs per remote session
 * (default 120) in fixed one-minute windows, counts refused attempts too, and answers 429 with
 * `Retry-After` past it. Two rules keep the web app inside that budget instead of hammering it:
 *
 * - One read at a time per URL: a GET already in flight is shared, never sent twice.
 * - After a 429, GETs fail fast in the browser until `Retry-After` has passed. Pollers wait for the
 *   gate (see `board/poll.ts`) and every view keeps its last good data meanwhile.
 *
 * Writes are never deduplicated or gated here: commands have their own budget on the plane, and a
 * refused command must reach the operator as the plane's own answer.
 */

/** Used when a 429 carries no readable `Retry-After`. */
export const DEFAULT_BACKOFF_S = 5;
/** Longest the browser waits on one 429: the plane's window is one minute. */
export const MAX_BACKOFF_S = 60;

let blockedUntil = 0;
const inflight = new Map<string, Shared<unknown>>();

/** Seconds from a `Retry-After` header (delta-seconds or an HTTP date), clamped to 1..60; null when absent or unreadable. */
export function retryAfterSeconds(header: string | null, now = Date.now()): number | null {
  if (header === null || header.trim() === "") return null;
  const n = Number(header);
  const s = Number.isFinite(n) ? n : (Date.parse(header) - now) / 1000;
  if (!Number.isFinite(s)) return null;
  return Math.min(MAX_BACKOFF_S, Math.max(1, Math.ceil(s)));
}

/** Records a 429 on a read: the gate stays closed for `seconds` (default 5). */
export function noteRateLimited(seconds: number | null, now = Date.now()): void {
  blockedUntil = Math.max(blockedUntil, now + (seconds ?? DEFAULT_BACKOFF_S) * 1000);
}

/** Milliseconds until reads may go out again; 0 when the gate is open. */
export function readGateRemaining(now = Date.now()): number {
  return Math.max(0, blockedUntil - now);
}

/**
 * Runs `send` for a GET of `key`, sharing a request already in flight. Each caller gets its own
 * copy of the parsed body, so one view mutating its rows cannot change another's.
 */
export function sharedRead<T>(key: string, send: () => Promise<T>): Promise<T> {
  const joined = inflight.get(key) as Shared<T> | undefined;
  if (joined) {
    joined.joiners += 1;
    return joined.promise.then(v => structuredClone(v));
  }
  const entry: Shared<T> = { joiners: 0, promise: send().finally(() => { inflight.delete(key); }) };
  inflight.set(key, entry as Shared<unknown>);
  // The first caller keeps the parsed body only when nobody joined; otherwise it gets a copy too.
  return entry.promise.then(v => (entry.joiners ? structuredClone(v) : v));
}

interface Shared<T> { joiners: number; promise: Promise<T> }

/** Test seam: forget the gate and any in-flight reads. */
export function resetReadBudget(): void {
  blockedUntil = 0;
  inflight.clear();
}
