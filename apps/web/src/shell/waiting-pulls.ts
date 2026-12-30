import { useEffect, useState } from "react";
import { api, ApiError, type WaitingPull, type WaitingPulls } from "../api.js";
import { startPolling } from "../board/poll.js";

/** The plane reads GitHub every five minutes; this only fetches what it kept, one read a minute while Home is open. */
const READ_MS = 60_000;
const OLD_MS = 30 * 60_000;
const LATER_PREFIX = "agentic-os.pull-later.v1:";

/** `reading` before the first answer, `off` when the plane has no such read, `unread` when it did not answer. */
export type PullsRead = WaitingPulls | "reading" | "off" | "unread";
export const pullKey = (p: Pick<WaitingPull, "repo" | "number">) => `${p.repo}#${p.number}`;

export function useWaitingPulls(active: boolean): PullsRead {
  const [read, setRead] = useState<PullsRead>("reading");
  useEffect(() => {
    if (!active) return;
    let disposed = false;
    const poller = startPolling(async () => {
      try {
        const answer = await api.waitingPulls();
        if (!disposed) setRead(answer);
      } catch (e) {
        // The last good answer stays, and its own time says how old it is.
        if (!disposed) setRead(was => typeof was === "object" ? { ...was } : e instanceof ApiError && e.status === 404 ? "off" : "unread");
      }
    }, READ_MS);
    return () => { disposed = true; poller.stop(); };
  }, [active]);
  return read;
}

/** What Home may say about pull requests now. `unread`: some of them are not known, so nothing may call all of it clear. */
export function pullsView(read: PullsRead, later: Later, now = Date.now()): { waiting: WaitingPull[]; unread: boolean; note: string } {
  if (read === "reading" || read === "off") return { waiting: [], unread: read === "reading", note: "" };
  if (read === "unread") return { waiting: [], unread: true, note: "Pull requests can't be read right now." };
  if (!read.configured) return { waiting: [], unread: false, note: "" };
  const waiting = read.waiting.filter(p => !(Date.parse(later[pullKey(p)] ?? "") > now));
  const never = read.repos.filter(r => !r.readAt);
  if (never.length) return { waiting, unread: true, note: never.some(r => r.failing) ? "Pull requests can't be read right now." : "Pull requests are still being read." };
  const age = now - Math.min(...read.repos.map(r => Date.parse(r.readAt!)));
  if (!(age > OLD_MS)) return { waiting, unread: false, note: "" };
  const minutes = Math.floor(age / 60_000), hours = Math.floor(minutes / 60);
  return { waiting, unread: true, note: `Pull requests were last read ${hours ? `${hours} ${hours === 1 ? "hour" : "hours"}` : `${minutes} minutes`} ago.` };
}

/** Until when each one is put off, in this browser only. */
export type Later = Record<string, string>;
export function readLater(workspace: string | null, storage?: Pick<Storage, "getItem">): Later {
  try {
    const value: unknown = JSON.parse((storage ?? globalThis.localStorage).getItem(LATER_PREFIX + (workspace || "default")) ?? "{}");
    return value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).filter((e): e is [string, string] => typeof e[1] === "string" && Number.isFinite(Date.parse(e[1])))) : {};
  } catch { return {}; }
}
export function useLater(workspace: string | null): [Later, (key: string, until: string | null) => void] {
  const [later, setLater] = useState(() => readLater(workspace));
  useEffect(() => setLater(readLater(workspace)), [workspace]);
  return [later, (key, until) => {
    // Read again first: another tab may have put one off too. One whose time passed is dropped.
    const { [key]: _old, ...rest } = readLater(workspace);
    const next = Object.fromEntries(Object.entries({ ...rest, ...(until ? { [key]: until } : {}) }).filter(([, at]) => Date.parse(at) > Date.now()));
    try { localStorage.setItem(LATER_PREFIX + (workspace || "default"), JSON.stringify(next)); } catch { /* it still holds for this page */ }
    setLater(next);
  }];
}

const ZONE = "Asia/Jerusalem";
const wall = (at: Date) => {
  const part = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: ZONE, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" })
    .formatToParts(at).map(p => [p.type, Number(p.value)]));
  return { day: Date.UTC(part.year!, part.month! - 1, part.day!), hour: part.hour!, minute: part.minute! };
};
/** The next 08:00 in Israel, whatever this device's own zone is. */
export function nextMorning(now = new Date()): Date {
  const { day, hour } = wall(now);
  const want = day + (hour < 8 ? 0 : 86_400_000) + 8 * 3_600_000;
  const there = wall(new Date(want));
  return new Date(want - (there.day + there.hour * 3_600_000 + there.minute * 60_000 - want));
}
/** When it returns, as the clock in Israel says it: "Thu 08:00". */
export const returnsAt = (iso: string) => new Intl.DateTimeFormat("en-GB", { timeZone: ZONE, weekday: "short", hour: "2-digit", minute: "2-digit" }).format(new Date(iso)).replace(",", "");
