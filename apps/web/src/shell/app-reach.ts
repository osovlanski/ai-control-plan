/**
 * What the Apps page says about an installed app. The plane serves its tools' effects from the app's own manifest;
 * nothing here decides what an app may do. That stays with the plane's pins and approvals.
 */
import type { AvailableApp, InstalledApp } from "../api.js";

export type ReachKind = "here" | "outside" | "money";
/** How far an effect goes, nearest first: each one is a ring further out. */
export const REACH: ReadonlyArray<{ effect: string; text: string; kind: ReachKind; word: string }> = [
  { effect: "read", text: "Reads", kind: "here", word: "Stays here" },
  { effect: "write_local", text: "Writes on this computer", kind: "here", word: "Stays here" },
  { effect: "external_write", text: "Changes things outside", kind: "outside", word: "Reaches outside" },
  { effect: "send", text: "Sends messages", kind: "outside", word: "Can send" },
  { effect: "spend", text: "Spends money", kind: "money", word: "Can spend" },
];

/** An effect this page does not know is named as it is, never dropped. */
export const otherEffects = (app: Pick<InstalledApp, "effects">) => app.effects.filter((e) => !REACH.some((r) => r.effect === e));

/** The few words under a tile: whether it is on, and then the furthest thing it can do. */
export function appWord(app: Pick<InstalledApp, "enabled" | "effects">): string {
  if (!app.enabled) return "Off";
  if (otherEffects(app).length && !app.effects.includes("spend")) return "Reach unknown";
  return REACH.filter((r) => app.effects.includes(r.effect)).at(-1)?.word ?? "Stays here";
}

export const RUNTIMES: Record<string, string> = { "claude-code": "Claude Code", codex: "Codex" };
export const runtimeNames = (app: Pick<InstalledApp, "runtimes">) => app.runtimes.map((r) => RUNTIMES[r] ?? r).join(" and ");

/** Whether missions can use it now. An app that is on still needs this version pinned and an agent that can run it. */
export function appLine(app: Pick<InstalledApp, "enabled" | "pinned" | "runtimes">): string {
  if (!app.enabled) return "Off. No mission can use it.";
  if (!app.pinned) return "On, but this version is not approved for missions.";
  if (!app.runtimes.length) return "On, but no agent here can run it.";
  return "On. Missions can use it.";
}

/** What a press lets in, said before the press. */
export function approvalFacts(app: Pick<AvailableApp, "effects"> & Partial<Pick<AvailableApp, "secrets" | "schedules">>): string[] {
  const outside = app.effects.some((e) => !["read", "write_local"].includes(e));
  return [
    outside ? "Some of its tools reach outside. Each of those steps asks you." : "Missions can use its tools. Your approval settings still decide which steps ask first.",
    ...(app.secrets?.length ? [`It needs ${app.secrets.map((s) => s.name).join(", ")}, set on the server.`] : []),
    ...(app.schedules ? [`It adds ${app.schedules === 1 ? "a schedule" : `${app.schedules} schedules`}, paused until you turn ${app.schedules === 1 ? "it" : "them"} on.`] : []),
    "Only this version. The next one asks again.",
  ];
}

const WORDS = ["No", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine"];
export function appsHeadline(apps: readonly Pick<InstalledApp, "enabled">[] | undefined, failed: boolean): string {
  if (!apps) return failed ? "Apps can’t be read." : "Reading apps…";
  if (!apps.length) return "No apps yet.";
  const on = apps.filter((a) => a.enabled).length;
  if (!on) return apps.length === 1 ? "The app is off." : "All apps are off.";
  return `${WORDS[on] ?? on} ${on === 1 ? "app is" : "apps are"} on.`;
}
