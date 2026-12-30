/** What the Usage page says: missions beside the Claude Code sessions outside them, in counts. A part nobody answered for is said to be missing, never zero. */
import type { CockpitUsage } from "../api.js";
import { cockpitDown, cockpitTrouble, things } from "./health-view.js";

export type Day = CockpitUsage["days"][number];
export type Finding = NonNullable<CockpitUsage["findings"]>[number];

/** "200 or more" is what is known when Cockpit gave as many sessions as it can. */
const sessions = (n: number, atLeast: boolean) => atLeast ? `${n} or more sessions` : things(n, "session");

export function usageHeadline(usage: CockpitUsage | undefined, error: Error | undefined): string {
  if (error) return cockpitDown(error) ?? "The numbers can’t be read.";
  if (!usage) return "Asking Cockpit";
  const { missions, outside, atLeast } = usage;
  if (outside === null) return `${things(missions, "mission")} ran.`;
  if (!missions && !outside) return "Nothing ran.";
  return outside ? `${things(missions, "mission")}, and ${sessions(outside, atLeast)} outside.` : `${things(missions, "mission")}, and nothing outside.`;
}
export const usageTrouble = (error: Error): string | null => cockpitTrouble(error, "telemetry.read", "these numbers");

/** A day is the workspace's own calendar day, so it is written as it came and never moved to the browser's zone. */
export function dayName(date: string, today: string, long = false): string {
  const at = Date.parse(`${date}T12:00:00Z`), back = Math.round((Date.parse(`${today}T12:00:00Z`) - at) / 86_400_000);
  if (back === 0) return "Today";
  if (back === 1 && long) return "Yesterday";
  return new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", day: "numeric", month: "short", ...(long ? { weekday: "long" as const } : {}) }).format(at).replace(",", "");
}
export function dayWords(day: Day): string {
  const missions = day.missions ? things(day.missions, "mission") : "No missions";
  if (day.outside === null) return day.missions ? `${missions}.` : "No missions.";
  if (!day.missions && !day.outside) return "Nothing ran.";
  return day.outside ? `${missions}, ${things(day.outside, "session")} outside.` : `${missions}, nothing outside.`;
}
/** The top of the chart: the fullest day, and at least four so that one mission does not fill it. */
export const topOf = (days: readonly Day[]): number => Math.max(4, ...days.map(d => d.missions + (d.outside ?? 0)));

const TOOLS = { href: "#/tools", label: "Open Tools" };
/** `n` counts what the sentence names; for the length of a file it is thousands of characters, and for a model a share in percent. */
export function findingWords(f: Finding): { title: string; text: string; link?: { href: string; label: string } } {
  const { n } = f, one = n === 1;
  switch (f.kind) {
    case "repeats": return { title: f.name ? `A session in ${f.name} kept failing` : "A session kept failing", text: `${things(n, "step")} there failed or ran again. No other session had more.` };
    case "denied": return { title: `${things(n, "step")} ${one ? "was" : "were"} refused`, text: "Claude Code asked for something it may not do. If it only reads, you can allow it in Claude Code’s settings." };
    case "unused-tools": return { title: `${things(n, "skill")} never used`, text: "Each one takes a little room in every session.", link: TOOLS };
    case "unused-servers": return { title: `${things(n, "MCP server")} never used`, text: "Each one is a connection to keep signed in.", link: TOOLS };
    case "slow-hooks": return { title: `${things(n, "hook")} ${one ? "runs" : "run"} slowly`, text: "A session waits while a hook runs.", link: TOOLS };
    case "long-instructions": return { title: "An instructions file is too long", text: `It has about ${n},000 characters. Past 40,000, an agent may not read all of it.` };
    case "instructions-differ": return { title: `${things(n, "instructions file")} ${one ? "is" : "are"} not up to date`, text: "One agent reads other instructions than the rest." };
    case "one-model": return { title: `${f.name ?? "One model"} did ${n}% of the work`, text: "Small edits, tests and searches often do well on a cheaper model." };
  }
}
