/** When something that was put off comes back. All of it is Israel time, whatever this device's own zone is. */
const ZONE = "Asia/Jerusalem", HOUR = 3_600_000, DAY = 24 * HOUR;
/** The clock on the wall in Israel, as if it were UTC, so that days and hours can be counted on it. */
const wall = (at: Date) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: ZONE, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" })
    .formatToParts(at).map(x => [x.type, Number(x.value)]));
  return Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!);
};
/** The moment that clock shows `want`. Asked twice, because the first guess can sit on the other side of a clock change. */
const moment = (want: number) => { let at = want; for (let i = 0; i < 2; i++) at += want - wall(new Date(at)); return new Date(at); };

export interface LaterChoice { label: string; at: string }
/** This evening, tomorrow morning and next week. One that is about to pass, or falls on another one, is left out. */
export function laterChoices(now = new Date()): LaterChoice[] {
  const clock = wall(now), day = Math.floor(clock / DAY) * DAY;
  const sunday = day + (7 - new Date(day).getUTCDay()) * DAY;
  return [
    ...(clock < day + 5 * HOUR ? [["This morning", day + 8 * HOUR] as const] : []),
    ...(clock < day + 17.5 * HOUR ? [["This evening", day + 18 * HOUR] as const] : []),
    ["Tomorrow morning", day + DAY + 8 * HOUR] as const,
    ...(sunday > day + DAY ? [["Next week", sunday + 8 * HOUR] as const] : []),
  ].map(([label, want]) => ({ label, at: moment(want).toISOString() }));
}

/** A `datetime-local` value, read as Israel time. Null when it is not a time to come within a year. */
export function pickedTime(value: string, now = new Date()): string | null {
  const want = Date.parse(`${value}Z`);
  if (!Number.isFinite(want)) return null;
  const at = moment(want);
  return at > now && at.getTime() - now.getTime() < 365 * DAY ? at.toISOString() : null;
}
/** What the time field starts with: the next full hour that is at least an hour away. */
export const nextHour = (now = new Date()) => new Date(Math.ceil((wall(now) + HOUR) / HOUR) * HOUR).toISOString().slice(0, 16);

/** When it returns: "today 18:00", "Thu 08:00", and with its date once the day alone could mean two of them. */
export function returnsAt(iso: string, now = new Date()): string {
  const at = wall(new Date(iso)), days = Math.floor(at / DAY) - Math.floor(wall(now) / DAY);
  const time = new Date(at).toISOString().slice(11, 16);
  const day = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "short", ...(days > 6 ? { day: "numeric", month: "short" } : {}) }).format(new Date(at)).replace(",", "");
  return `${days <= 0 ? "today" : day} ${time}`;
}
