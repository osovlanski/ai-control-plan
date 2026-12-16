/**
 * The notifier's own de-duplication record: a small JSON file, never the plane database. A key is
 * `task:<id>` (with the stage rule that was announced) or `report:<windowId>`. Each key remembers the
 * sinks that already took the message, so a sink that failed is retried alone on the next poll.
 */
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomBytes } from "node:crypto";

/** `suppressed`: a `limit-paused` return inside the cooldown, recorded so it is not announced later while the task stays paused. */
export interface SentEntry { rule: string; sinks: string[]; at: string; suppressed?: true }
/**
 * `limitPausedAt` (task ID to the time its `limit-paused` message last went out) outlives the `sent`
 * record, which is dropped when the task leaves `needs-you`; it is what the per-task cooldown reads.
 * Additive: an older notifier ignores it, and a file without it reads as empty.
 */
export interface NotifierState { version: 1; sent: Record<string, SentEntry>; limitPausedAt?: Record<string, string> }

/** How many morning-report keys to keep; older ones can no longer be the latest window. */
export const REPORT_KEYS_KEPT = 30;

export const emptyState = (): NotifierState => ({ version: 1, sent: {} });

/**
 * Reads the state file. A file that does not parse (a torn write on a full disk, a hand edit) is
 * moved aside to `<path>.corrupt-<time>` and the notifier starts empty, rather than exiting into a
 * restart loop. Starting empty can repeat a message for a task that still needs you: at-least-once.
 */
export function readState(path: string, now = new Date(), log: (line: string) => void = () => undefined): NotifierState {
  if (!existsSync(path)) return emptyState();
  let raw: Partial<NotifierState> | undefined;
  try { raw = JSON.parse(readFileSync(path, "utf8")) as Partial<NotifierState>; } catch { raw = undefined; }
  if (raw && raw.version === 1 && raw.sent && typeof raw.sent === "object" && !Array.isArray(raw.sent)) {
    const lp = raw.limitPausedAt;
    return { version: 1, sent: raw.sent, ...(lp && typeof lp === "object" && !Array.isArray(lp) ? { limitPausedAt: lp } : {}) };
  }
  const aside = `${path}.corrupt-${now.toISOString().replace(/[:.]/g, "-")}`;
  renameSync(path, aside);
  log(`state file ${path} was not a version 1 state file; moved it to ${aside} and started empty`);
  return emptyState();
}

export function writeState(path: string, state: NotifierState): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
  const fd = openSync(tmp, "r"); fsyncSync(fd); closeSync(fd);
  renameSync(tmp, path);
}

/** Drops report keys beyond the newest `REPORT_KEYS_KEPT`. Task keys are pruned by the poller. */
export function pruneReports(state: NotifierState): void {
  const reports = Object.entries(state.sent).filter(([k]) => k.startsWith("report:")).sort((a, b) => (a[1].at < b[1].at ? 1 : -1));
  for (const [k] of reports.slice(REPORT_KEYS_KEPT)) delete state.sent[k];
}

/** Drops cooldown records older than the cooldown: they can no longer suppress anything. */
export function pruneLimitPaused(state: NotifierState, now: Date, cooldownMs: number): boolean {
  if (!state.limitPausedAt) return false;
  let changed = false;
  for (const [id, at] of Object.entries(state.limitPausedAt)) {
    const t = Date.parse(at);
    if (!Number.isFinite(t) || now.getTime() - t >= cooldownMs) { delete state.limitPausedAt[id]; changed = true; }
  }
  if (Object.keys(state.limitPausedAt).length === 0) delete state.limitPausedAt;
  return changed;
}
