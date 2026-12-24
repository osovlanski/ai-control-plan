import { vi } from "vitest";
import { WAIT_LIMIT_MS } from "../../../../vitest.shared.js";

// Taken at import, before a test fakes the timers: a wait runs on the real clock, however the plane's clock moves.
const { setTimeout: later, setImmediate: nextTurn } = globalThis;
const realNow = performance.now.bind(performance);
/** The first polls follow the event loop, so a state the plane leaves again soon is still seen. */
const TURNS = 400;

/** Waits until `read` gives a value `ok` accepts, and returns it. */
export async function poll<T>(read: () => Promise<T> | T, ok: (v: T) => boolean, label?: string): Promise<T> {
  const start = realNow();
  for (let i = 0; ; i++) {
    const v = await read();
    if (ok(v)) return v;
    if (realNow() - start > WAIT_LIMIT_MS) throw new Error(`timed out waiting${label ? ` for ${label}` : `; last ${JSON.stringify(v)}`}`);
    await new Promise<void>((r) => { if (i < TURNS) nextTurn(r); else later(r, 5); });
  }
}

/** Waits until `what` holds. */
export async function until(what: () => Promise<boolean> | boolean, label: string): Promise<void> {
  await poll(what, (v) => v, label);
}

/** Waits until `check` stops throwing, and returns what it returned. */
export function eventually<T>(check: () => Promise<T> | T, options: { interval?: number } = {}): Promise<T> {
  return vi.waitFor(check, { interval: 20, ...options, timeout: WAIT_LIMIT_MS });
}
