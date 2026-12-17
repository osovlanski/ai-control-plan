import type { Schedule, ScheduleOccurrence } from "@agent-plane/core";

/**
 * View helpers for the Scheduled missions page. Nothing here decides when a schedule fires:
 * `nextFireAt`, `lastFiredAt`, `activeTaskId` and `queuedCount` are the plane's. These only
 * word a cron expression, group identical schedules and format the plane's instants.
 */

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const num = (field: string) => /^\d+$/.test(field);
const list = (field: string) => /^\d+(,\d+)*$/.test(field);
const pad = (n: number) => String(n).padStart(2, "0");
const ordinal = (n: number) => {
  const tens = n % 100;
  if (tens >= 11 && tens <= 13) return `${n}th`;
  return `${n}${["th", "st", "nd", "rd"][n % 10] ?? "th"}`;
};
const join = (parts: string[]) => parts.length <= 1 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;

function days(field: string): string | null {
  if (field === "*") return "Every day";
  if (field === "1-5") return "Weekdays";
  const values = list(field) ? [...new Set(field.split(",").map(Number).map(d => d % 7))].sort((a, b) => a - b) : null;
  if (!values || values.some(d => d > 6)) return null;
  if (values.length === 2 && values[0] === 0 && values[1] === 6) return "Weekends";
  return `Every ${join(values.map(d => DAYS[d]!))}`;
}

/**
 * A plain sentence for the common 5-field cron shapes, in the schedule's own time zone, or
 * null when the expression is not one of them (the page then shows the expression itself).
 */
export function describeCron(cron: string): string | null {
  const fields = cron.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const [minute, hour, dom, month, dow] = fields as [string, string, string, string, string];
  if (month !== "*") return null;
  const everyDay = dom === "*" && dow === "*";
  if (everyDay && minute === "*" && hour === "*") return "Every minute";
  const step = /^\*\/(\d+)$/;
  if (everyDay && hour === "*" && step.test(minute)) return `Every ${step.exec(minute)![1]} minutes`;
  if (!num(minute) || Number(minute) > 59) return null;
  const mm = pad(Number(minute));
  if (everyDay && hour === "*") return `Every hour at :${mm}`;
  if (everyDay && step.test(hour)) return `Every ${step.exec(hour)![1]} hours at :${mm}`;
  if (!list(hour)) return null;
  const hours = hour.split(",").map(Number);
  if (hours.some(h => h > 23)) return null;
  const at = `at ${join(hours.map(h => `${pad(h)}:${mm}`))}`;
  if (dom === "*") {
    const day = days(dow);
    return day ? `${day} ${at}` : null;
  }
  if (num(dom) && dow === "*" && Number(dom) >= 1 && Number(dom) <= 31) return `Monthly on the ${ordinal(Number(dom))} ${at}`;
  return null;
}

/** Identical schedules (same goal, cron and zone) are one row: 17 copies of "nightly retro" read as one. */
export interface ScheduleGroup {
  key: string;
  goal: string;
  cron: string;
  timezone: string;
  members: Schedule[];
  /** The earliest next run among the members, as the plane computed it. */
  nextFireAt?: string;
  /** The member that fired most recently. */
  last?: Schedule;
  activeTaskIds: string[];
  queued: number;
  system: boolean;
}

export function scheduleKey(s: Pick<Schedule, "intent" | "cron" | "timezone">): string {
  return [s.intent.goal.trim().replace(/\s+/g, " ").toLowerCase(), s.cron.trim().replace(/\s+/g, " "), s.timezone].join("\u0000");
}

function group(rows: Schedule[]): ScheduleGroup[] {
  const groups = new Map<string, Schedule[]>();
  for (const s of rows) {
    const key = scheduleKey(s);
    groups.set(key, [...(groups.get(key) ?? []), s]);
  }
  return [...groups].map(([key, members]) => {
    const first = members[0]!;
    const next = members.map(m => m.nextFireAt).filter((v): v is string => !!v).sort()[0];
    const last = members.filter(m => m.lastFiredAt).sort((a, b) => b.lastFiredAt!.localeCompare(a.lastFiredAt!))[0];
    return {
      key, goal: first.intent.goal, cron: first.cron, timezone: first.timezone, members,
      ...(next ? { nextFireAt: next } : {}), ...(last ? { last } : {}),
      activeTaskIds: members.map(m => m.activeTaskId).filter((v): v is string => !!v),
      queued: members.reduce((n, m) => n + m.queuedCount, 0),
      system: members.every(m => m.kind === "system"),
    };
  });
}

/**
 * Enabled schedules, soonest first, and paused ones, most copies first. A disabled schedule's
 * stored `nextFireAt` is not a run that will happen, so paused groups never sort or show by it.
 */
export function partitionSchedules(rows: Schedule[]): { active: ScheduleGroup[]; paused: ScheduleGroup[] } {
  const active = group(rows.filter(s => s.enabled)).sort((a, b) =>
    (a.nextFireAt ?? "￿").localeCompare(b.nextFireAt ?? "￿") || a.goal.localeCompare(b.goal));
  const paused = group(rows.filter(s => !s.enabled)).map(g => {
    const { nextFireAt: _stale, ...rest } = g;
    return rest;
  }).sort((a, b) => b.members.length - a.members.length || a.goal.localeCompare(b.goal));
  return { active, paused };
}

/** The last run of each schedule that has one, newest first. `lastTaskId` is the plane's display field. */
export function recentRuns(rows: Schedule[], limit = 6): Array<{ schedule: Schedule; at: string; taskId?: string }> {
  return rows.filter(s => s.lastFiredAt)
    .sort((a, b) => b.lastFiredAt!.localeCompare(a.lastFiredAt!))
    .slice(0, limit)
    .map(s => ({ schedule: s, at: s.lastFiredAt!, ...(s.lastTaskId ? { taskId: s.lastTaskId } : {}) }));
}

/** What one recorded occurrence did, in words. */
export function occurrenceText(o: ScheduleOccurrence): string {
  switch (o.outcome) {
    case "created": return o.queuedAt ? "Started a mission after waiting in the queue" : "Started a mission";
    case "queued": return `Queued behind the previous run${o.queuePosition ? ` (position ${o.queuePosition})` : ""}`;
    case "skipped-overlap": return "Skipped: the previous run was still going";
    case "skipped-catch-up": return "Skipped: missed while the plane was off";
    case "skipped-disabled": return "Skipped: the schedule was paused";
    // API 2.43: the workspace's schedules.maxFiresPerDay was already used today.
    case "skipped-cap": return "Skipped: daily cap reached";
  }
}

/** "in 14 hours", "2 days ago". `locale` is the browser's unless a test pins one. */
export function relativeTime(iso: string, now: number, locale?: string): string {
  const diff = Date.parse(iso) - now;
  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  const abs = Math.abs(diff);
  if (abs < 60_000) return rtf.format(Math.round(diff / 1000), "second");
  if (abs < 3_600_000) return rtf.format(Math.round(diff / 60_000), "minute");
  if (abs < 86_400_000) return rtf.format(Math.round(diff / 3_600_000), "hour");
  return rtf.format(Math.round(diff / 86_400_000), "day");
}

/** A plane instant in the viewer's own time zone. */
export function localTime(iso: string, locale?: string, timeZone?: string): string {
  return new Intl.DateTimeFormat(locale, {
    weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", ...(timeZone ? { timeZone } : {}),
  }).format(new Date(iso));
}
