import type { Mission } from "../board/execution.js";
import { formatAge, processState, type ProcessDetail } from "./model.js";

/** What a mission was doing in one stretch of time. `over` = it ended, and nobody has read yet when it ran. */
export type SpanKind = "running" | "needs" | "waiting" | "over";
export interface Span { kind: SpanKind; from: number; to: number }
export interface Tube {
  spans: Span[];
  /** When it was over; null while it is not. */
  ended: number | null;
  /** Said in place of the tube when there is nothing to draw in the time shown. */
  words: string | null;
}

const TERMINAL: Record<string, string> = { COMPLETED: "Done", FAILED: "Failed", CANCELLED: "Stopped" };
const HOUR = 3_600_000;
/** The lengths of time the page can show, in hours. A run has a time limit, so none needs more than a day. */
const WINDOWS = [1, 2, 6, 12, 24] as const;

/** The stretches in which any run of the mission was going; parallel runs count once. */
function ran(p: ProcessDetail | undefined, now: number): Array<[number, number]> {
  const runs = (p?.detail.runs ?? [])
    // The plane's clock can be a little ahead of this one: nothing begins after now.
    .map((r): [number, number] => [Math.min(now, Date.parse(r.started_at)), r.ended_at ? Math.min(now, Date.parse(r.ended_at)) : now])
    .filter(([from, to]) => Number.isFinite(from) && Number.isFinite(to) && to >= from)
    .sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const [from, to] of runs) {
    const last = merged.at(-1);
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else merged.push([from, to]);
  }
  return merged;
}

/** One mission in time, from its runs' own start and end and, for an approval, when it was asked. */
export function missionSpans(task: Mission, p: ProcessDetail | undefined, now: number): { spans: Span[]; ended: number | null } {
  const state = processState(task);
  const runs = ran(p, now);
  const created = Date.parse(task.createdAt), updated = Date.parse(task.updatedAt);
  const spans: Span[] = [];
  for (const [from, to] of runs) {
    const before = spans.at(-1);
    if (before && from > before.to) spans.push({ kind: "waiting", from: before.to, to: from });
    spans.push({ kind: "running", from, to });
  }
  const last = runs.at(-1)?.[1];
  if (TERMINAL[task.state]) {
    const ended = last ?? updated;
    return { spans: spans.length ? spans : [{ kind: "over", from: Math.min(created, ended), to: ended }], ended };
  }
  if (state === "NEEDS-YOU") {
    const asked = p?.attention && p.attention !== "unavailable"
      ? p.attention.approvals.map(a => Date.parse(a.at ?? "")).filter(Number.isFinite) : [];
    const since = Math.min(now, asked.length ? Math.min(...asked) : last !== undefined && last < now ? last : updated);
    const kept = spans.filter(s => s.from < since).map(s => ({ ...s, to: Math.min(s.to, since) }));
    return { spans: [...kept, { kind: "needs", from: since, to: now }], ended: null };
  }
  if (state === "WAITING") return { spans: [...spans, { kind: "waiting", from: Math.min(now, last ?? created), to: now }], ended: null };
  // Its runs are not read yet, but the plane says it runs.
  if (!spans.length && state !== "CREATED") spans.push({ kind: "running", from: Math.min(created, now), to: now });
  return { spans, ended: null };
}

/** The shortest time that shows the start of everything that runs; with nothing running, of the latest thing that happened. */
export function hoursShown(tasks: readonly Mission[], details: Record<string, ProcessDetail>, now: number): number {
  const running = tasks.filter(t => processState(t) === "RUNNING")
    .map(t => missionSpans(t, details[t.id], now).spans[0]?.from ?? Date.parse(t.createdAt));
  const since = running.length ? Math.min(...running)
    : Math.max(...tasks.filter(t => t.state !== "CREATED").map(t => missionSpans(t, details[t.id], now).ended ?? now), 0);
  return WINDOWS.find(h => since >= now - h * HOUR) ?? WINDOWS.at(-1)!;
}

export function tubeOf(task: Mission, p: ProcessDetail | undefined, now: number, hours: number): Tube {
  const { spans, ended } = missionSpans(task, p, now);
  const start = now - hours * HOUR;
  if (ended !== null && ended < start) return { spans: [], ended, words: `${TERMINAL[task.state]} ${formatAge(new Date(ended).toISOString(), now)} ago` };
  return { spans: spans.filter(s => s.to >= start), ended, words: null };
}

/** Where a stretch lies, in percent of the time shown, from its right end. What began earlier is cut at the left. */
export function placeSpan(span: Span, now: number, hours: number): { right: number; width: number; cut: boolean } {
  const all = hours * HOUR, start = now - all;
  const from = Math.max(span.from, start);
  return { right: ((now - span.to) / all) * 100, width: (Math.max(0, span.to - from) / all) * 100, cut: span.from < start };
}

export const axisWords = (hours: number): [string, string] =>
  [hours === 1 ? "1 hour ago" : `${hours} hours ago`, hours === 1 ? "30 min" : hours === 2 ? "1 hour" : `${hours / 2} hours`];

const WORDS = ["None", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine"];
/** The page's title: what needs you, else what runs. Null while nobody can say. */
export function processesHeadline(tasks: readonly Mission[], known: boolean): string | null {
  if (!known) return null;
  const count = (state: string) => tasks.filter(t => processState(t) === state && !(state === "NEEDS-YOU" && t.place?.laterUntil)).length;
  const needs = count("NEEDS-YOU"), running = count("RUNNING");
  if (needs) return `${WORDS[needs] ?? needs} ${needs === 1 ? "needs" : "need"} you.`;
  if (running) return `${WORDS[running] ?? running} running.`;
  return "Nothing is running.";
}
