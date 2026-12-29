import type { Mission } from "../board/execution.js";
import { neverStarted, type HistoryRow } from "./historyPrefs.js";

const plain = (text: string) => text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();

/** Every word of the search appears somewhere in the mission's text or id, in any order. Accents and Hebrew points are ignored. */
export function matchesMission(task: Pick<Mission, "id" | "goal">, query: string): boolean {
  const text = plain(`${task.goal} ${task.id}`);
  return plain(query).split(/\s+/).every(word => text.includes(word));
}

export const OLDER_THAN_DAYS = [7, 30, 90] as const;
export type PickKey = "all" | "never" | `${typeof OLDER_THAN_DAYS[number]}`;

/**
 * The rows that one press ticks. Only a mission that ended or never started can be hidden, so a mission that runs or
 * waits for you is in no pick. "All" is all of those; the clean-up picks also leave out what you pinned.
 * Age is the time since the plane last updated the mission. A pick with nothing in it is left out, and so is an age that
 * would tick the very same rows as the next one.
 */
export function picksOf(rows: readonly HistoryRow[], now = Date.now()): Array<{ key: PickKey; ids: string[] }> {
  const ended = rows.filter(r => r.group === "other"), loose = ended.filter(r => !r.pinned && !r.archived);
  const ids = (list: readonly HistoryRow[]) => list.map(r => r.task.id);
  const older = OLDER_THAN_DAYS.map(days => ({ key: `${days}` as const, ids: ids(loose.filter(r => now - Date.parse(r.task.updatedAt) > days * 86_400_000)) }));
  return [
    { key: "all" as const, ids: ids(ended) },
    ...older.filter((p, i) => p.ids.length !== older[i + 1]?.ids.length),
    { key: "never" as const, ids: ids(loose.filter(r => neverStarted(r.task) || r.task.state === "CANCELLED")) },
  ].filter(p => p.ids.length > 0);
}

/** What Clean up starts with: a month and older, or else what never started or was cancelled, or else a week and older. */
export const cleanUpPick = (picks: ReturnType<typeof picksOf>) =>
  (["30", "90", "never", "7"] as const).map(key => picks.find(p => p.key === key)).find(Boolean);
