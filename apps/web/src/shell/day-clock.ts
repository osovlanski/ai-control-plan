/**
 * What the Scheduled page's clock draws. The plane says when a schedule runs and what each run did
 * (`GET /api/schedules/runs`); this only gives a run its place on the ring, its colour and its words.
 */
import type { AutopilotStateV1, ScheduleDay, ScheduleOccurrence } from "@agent-plane/core";
import { missionState, type Mission } from "../board/execution.js";
import { describeState, pulseGroup, type PulseGroup } from "../orbital.js";
import { occurrenceText, relativeTime, type ScheduleGroup } from "./schedule-view.js";

/** The middle of the glass, as a share of the picture's width: RADIUS / SCALE in `orbit/ring.py`. */
export const RING = 1.12 / 2.72;
/** Two marks need this many minutes between them, or they would lie on top of each other on a phone. */
const APART = 45;
/** A schedule that runs more often than this on one day gets small dots, which cannot be pressed, and one row in the list. */
const OFTEN = 12;

/** Noon is at the top and midnight at the bottom, clockwise. Radians, from three o'clock on, as a circle is drawn. */
export const hourAngle = (hour: number) => ((hour / 24) * 360 + 90) * (Math.PI / 180);
/** A point on the clock, in percent of its width. */
export function clockPoint(hour: number, radius = RING): { left: number; top: number } {
  const a = hourAngle(hour);
  return { left: 50 + Math.cos(a) * radius * 100, top: 50 + Math.sin(a) * radius * 100 };
}
/** The hour a clock on the wall shows at an instant, where the reader is: 13.5 is half past one. */
export function wallHour(iso: string | number): number {
  const at = new Date(iso);
  return at.getHours() + at.getMinutes() / 60;
}

export interface Run {
  key: string;
  group: ScheduleGroup;
  at: string;
  /** The bead: `waiting` for a run that is still to come. */
  bead: PulseGroup;
  words: string;
  planned: boolean;
  /** Identical copies that run at the same moment. */
  copies: number;
}
export interface DayRuns {
  runs: Run[];
  /** Schedules that run too often to press each run, with what the plane listed of them. */
  often: Array<{ group: ScheduleGroup; runs: Run[]; more: boolean }>;
  count: number;
  more: boolean;
}

/** The worst news first: what one mark says when it stands for several runs. */
const NEWS: PulseGroup[] = ["failed", "attention", "running", "unknown", "waiting", "done", "ready", "cancelled"];
const worst = (beads: PulseGroup[]) => NEWS.find((g) => beads.includes(g)) ?? "unknown";

/** The bead and the words of one recorded occurrence. A mission the board does not hold any more is only known to have started. */
export function recordedRun(o: ScheduleOccurrence, tasks: Mission[]): { bead: PulseGroup; words: string } {
  if (o.outcome === "queued") return { bead: "waiting", words: occurrenceText(o) };
  if (o.outcome !== "created") return { bead: "cancelled", words: occurrenceText(o) };
  const task = tasks.find((t) => t.id === o.taskId);
  if (!task) return { bead: "ready", words: occurrenceText(o) };
  const state = missionState(task);
  return { bead: pulseGroup(state), words: describeState(state).label };
}

export function dayRuns(day: ScheduleDay, groups: ScheduleGroup[], tasks: Mission[], now: number): DayRuns {
  const of = new Map(groups.flatMap((g) => g.members.map((m) => [m.scheduleId, g] as const)));
  const merged = new Map<string, Run>();
  const more = new Set<string>();
  for (const s of day.schedules) {
    const group = of.get(s.scheduleId);
    if (!group) continue; // Made or removed between the two reads: the next one has it.
    if (s.more) more.add(group.key);
    const add = (at: string, bead: PulseGroup, words: string, planned: boolean) => {
      const key = `${group.key}\u0000${at}`;
      const twin = merged.get(key);
      merged.set(key, twin
        ? { ...twin, bead: worst([twin.bead, bead]), words: worst([twin.bead, bead]) === twin.bead ? twin.words : words, copies: twin.copies + 1 }
        : { key, group, at, bead, words, planned, copies: 1 });
    };
    for (const o of s.recorded) { const { bead, words } = recordedRun(o, tasks); add(o.occurrenceAt, bead, words, false); }
    for (const at of s.planned) add(at, "waiting", Date.parse(at) <= now ? "Due now" : "Planned", true);
  }
  const all = [...merged.values()].sort((a, b) => a.at.localeCompare(b.at) || a.group.goal.localeCompare(b.group.goal));
  const each = new Map<ScheduleGroup, Run[]>();
  for (const r of all) each.set(r.group, [...each.get(r.group) ?? [], r]);
  const often = [...each].filter(([g, runs]) => runs.length > OFTEN || more.has(g.key)).map(([group, runs]) => ({ group, runs, more: more.has(group.key) }));
  const dense = new Set(often.map((o) => o.group));
  return { runs: all.filter((r) => !dense.has(r.group)), often, count: all.reduce((n, r) => n + r.copies, 0), more: more.size > 0 };
}

export interface Mark { hour: number; runs: Run[]; bead: PulseGroup }

/** The runs as marks. Runs too close together share one, at the first one's hour, so no mark hides another. */
export function marks(runs: Run[]): Mark[] {
  const out: Mark[] = [];
  for (const run of [...runs].sort((a, b) => wallHour(a.at) - wallHour(b.at))) {
    const hour = wallHour(run.at);
    const last = out.at(-1);
    if (last && (hour - last.hour) * 60 < APART) last.runs.push(run);
    else out.push({ hour, runs: [run], bead: run.bead });
  }
  for (const m of out) m.bead = worst(m.runs.map((r) => r.bead));
  // Just before midnight and just after it are neighbours on a ring: the late one makes a little room.
  const first = out[0], last = out.at(-1);
  if (first && last && first !== last) last.hour = Math.min(last.hour, first.hour + 24 - APART / 60);
  return out;
}

/** The part of the ring an Autopilot window covers, for the windows open at some time on this day. */
export function windowArcs(day: Pick<ScheduleDay, "from" | "to">, windows: AutopilotStateV1["windows"]): Array<{ id: string; from: number; to: number }> {
  return windows.filter((w) => Date.parse(w.opensAt) < Date.parse(day.to) && Date.parse(w.closesAt) > Date.parse(day.from)).map((w) => {
    const from = wallHour(w.opensAt), to = wallHour(w.closesAt);
    return { id: w.id, from, to: to > from ? to : to + 24 };
  });
}
export function arcPath(from: number, to: number, radius: number): string {
  const p = (hour: number) => { const { left, top } = clockPoint(hour, radius); return `${left.toFixed(2)} ${top.toFixed(2)}`; };
  return `M${p(from)}A${radius * 100} ${radius * 100} 0 ${to - from > 12 ? 1 : 0} 1 ${p(to)}`;
}

export const timeText = (iso: string | number) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** "in 40 minutes", "in 2 h 10 min", "in 3 days". */
export function untilText(iso: string, now: number): string {
  const minutes = Math.round((Date.parse(iso) - now) / 60_000);
  if (minutes <= 0) return "due now";
  if (minutes < 60) return `in ${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  if (minutes >= 1440) return relativeTime(iso, now);
  return `in ${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ""}`;
}

const dayNumber = (at: Date) => Date.UTC(at.getFullYear(), at.getMonth(), at.getDate()) / 86_400_000;
/** "today at 02:00", "tomorrow at 02:00", "on Monday at 09:30", "on 14 Jan at 09:30". */
export function whenWords(iso: string, now: number): string {
  const at = new Date(iso);
  const days = dayNumber(at) - dayNumber(new Date(now));
  const day = days === 0 ? "today" : days === 1 ? "tomorrow" : days === -1 ? "yesterday"
    : Math.abs(days) < 7 ? `on ${at.toLocaleDateString([], { weekday: "long" })}` : `on ${at.toLocaleDateString([], { day: "numeric", month: "short" })}`;
  return `${day} at ${timeText(iso)}`;
}

/** The page's title: the one thing a reader came for. */
export function scheduleHeadline(s: { groups: number; enabled: number; next?: string; now: number; day?: { name: string; count: number; more: boolean } }): string {
  if (!s.groups) return "Nothing repeats yet.";
  if (s.day) return !s.day.count ? `Nothing on ${s.day.name}.` : `${s.day.more ? "More than " : ""}${s.day.count} ${s.day.count === 1 ? "run" : "runs"} on ${s.day.name}.`;
  if (!s.enabled) return "Every schedule is paused.";
  if (!s.next) return "Nothing is planned.";
  if (Date.parse(s.next) <= s.now) return "A run is due now.";
  return `Next ${whenWords(s.next, s.now).replace(/^today /, "")}.`;
}

/** One sentence on the beads of the last runs. */
export function pastText(beads: PulseGroup[]): string {
  if (!beads.length) return "Not run yet";
  const n = (g: PulseGroup) => beads.filter((b) => b === g).length;
  const say = (count: number, what: string) => beads.length === 1 ? `The last run ${what}` : count === beads.length ? `All of the last ${count} runs ${what}` : `${count} of the last ${beads.length} runs ${what}`;
  if (n("failed")) return say(n("failed"), "failed");
  if (n("attention")) return say(n("attention"), n("attention") === 1 ? "needs you" : "need you");
  if (n("cancelled")) return say(n("cancelled"), n("cancelled") === 1 ? "was skipped or cancelled" : "were skipped or cancelled");
  if (n("running")) return "Running now";
  return n("done") === beads.length ? say(beads.length, "worked") : "No recent run failed";
}
