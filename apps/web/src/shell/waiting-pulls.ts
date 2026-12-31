import { useEffect, useReducer, useState } from "react";
import { api, ApiError, type WaitingPull, type WaitingPulls } from "../api.js";
import { startPolling } from "../board/poll.js";
import { whyNot } from "./missionPlaces.js";

/** The plane reads GitHub every five minutes; this only fetches what it kept, one read a minute while Home is open. */
const READ_MS = 60_000;
const OLD_MS = 30 * 60_000;
/** A change of our own wins until the page has surely read the list again. */
const SETTLE_MS = READ_MS + 30_000;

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
export function pullsView(read: PullsRead, later: Later = {}, now = Date.now()): { waiting: WaitingPull[]; unread: boolean; note: string } {
  if (read === "reading" || read === "off") return { waiting: [], unread: read === "reading", note: "" };
  if (read === "unread") return { waiting: [], unread: true, note: "Pull requests can't be read right now." };
  if (!read.configured) return { waiting: [], unread: false, note: "" };
  const waiting = read.waiting.filter(p => !(Date.parse((Object.hasOwn(later, pullKey(p)) ? later[pullKey(p)] : p.laterUntil) ?? "") > now));
  const never = read.repos.filter(r => !r.readAt);
  if (never.length) return { waiting, unread: true, note: never.some(r => r.failing) ? "Pull requests can't be read right now." : "Pull requests are still being read." };
  const age = now - Math.min(...read.repos.map(r => Date.parse(r.readAt!)));
  if (!(age > OLD_MS)) return { waiting, unread: false, note: "" };
  const minutes = Math.floor(age / 60_000), hours = Math.floor(minutes / 60);
  return { waiting, unread: true, note: `Pull requests were last read ${hours ? `${hours} ${hours === 1 ? "hour" : "hours"}` : `${minutes} minutes`} ago.` };
}

/** What was just pressed here, until the plane's own list has it: put off until then, or null for brought back. */
export type Later = Record<string, string | null>;
const pressed = new Map<string, { until: string | null; ends: number }>();
/** Test seam. */
export const resetPullLater = () => pressed.clear();

/** Later on a pull request is the same Later as on a mission: the plane keeps it, for every device. Resolves to what went wrong, or null. */
export function usePullLater(): [Later, (pull: WaitingPull, until: string | null) => Promise<string | null>] {
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const now = Date.now();
  return [Object.fromEntries([...pressed].filter(([, p]) => p.ends > now).map(([key, p]) => [key, p.until])), async (pull, until) => {
    const key = pullKey(pull), mine = { until, ends: Infinity };
    pressed.set(key, mine); redraw();
    try {
      await api.pullLater(pull.repo.split("/")[1] ?? pull.repo, pull.number, until);
      mine.ends = Date.now() + SETTLE_MS;
      return null;
    } catch (e) {
      if (pressed.get(key) === mine) pressed.delete(key);
      redraw();
      return whyNot(e);
    }
  }];
}
