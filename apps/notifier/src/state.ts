/**
 * The notifier's own de-duplication record: a small JSON file, never the plane database. A key is
 * `task:<id>` (with the stage rule that was announced) or `report:<windowId>`. Each key remembers the
 * sinks that already took the message, so a sink that failed is retried alone on the next poll.
 */
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomBytes } from "node:crypto";

export interface SentEntry { rule: string; sinks: string[]; at: string }
export interface NotifierState { version: 1; sent: Record<string, SentEntry> }

/** How many morning-report keys to keep; older ones can no longer be the latest window. */
export const REPORT_KEYS_KEPT = 30;

export const emptyState = (): NotifierState => ({ version: 1, sent: {} });

export function readState(path: string): NotifierState {
  if (!existsSync(path)) return emptyState();
  const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<NotifierState>;
  if (raw.version !== 1 || !raw.sent || typeof raw.sent !== "object") throw new Error(`notifier state file ${path} is not a version 1 state file`);
  return { version: 1, sent: raw.sent };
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
