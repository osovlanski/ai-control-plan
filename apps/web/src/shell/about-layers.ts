/**
 * What the four layers of About hold, and whether each part works in THIS workspace. A part whose state the plane
 * serves is read from it. The rest are fixed here: they are in every install, only compare, are set up outside the
 * plane, or are not built. A read that failed says so, and never falls back to a guess.
 */
import type { AutopilotStateV1 } from "@agent-plane/core";
import type { Assistant, InstalledApp, RuntimeCatalog, Workspace } from "../api.js";

export type PartState = "on" | "off" | "trial" | "apart" | "planned" | "unread";
/** In the order the key shows them. */
export const PART_STATES: ReadonlyArray<readonly [PartState, string]> = [
  ["on", "On"], ["off", "Off here"], ["trial", "Only watches"], ["apart", "Set up on the server"], ["planned", "Not built yet"], ["unread", "Can't be read"],
];
export const stateWord = (state: PartState) => PART_STATES.find(([id]) => id === state)![1];

/** Null is a read that failed. */
export interface PlaneReads {
  workspace: Workspace | null;
  assistants: Assistant[] | null;
  catalog: RuntimeCatalog | null;
  autopilot: AutopilotStateV1 | null;
  /** "off" when this plane has no link to Cockpit's list. */
  apps: InstalledApp[] | "off" | null;
}

export interface Part { name: string; state: PartState; text: string }

const onOff = (on: boolean | undefined): PartState => (on === undefined ? "unread" : on ? "on" : "off");
const part = (name: string, state: PartState, text: string): Part => ({ name, state, text });

function apps(read: PlaneReads["apps"]): Part {
  const text = "Agents you install from Cockpit, such as DIY.";
  if (read === null) return part("Apps", "unread", text);
  if (read === "off" || !read.some((a) => a.enabled)) return part("Apps", "off", text);
  const n = read.filter((a) => a.enabled).length;
  return part("Apps", "on", `${text} ${n === 1 ? "One is" : `${n} are`} on.`);
}

const WHY: Record<string, string> = { missing: "It is not signed in.", expired: "Its sign-in has expired.", unknown: "Its sign-in was not checked yet." };

/** One runtime of the plane's catalogue. Several agents of one kind count as on when any of them is ready. */
function driver(provider: string, label: string, scaffold: boolean, assistants: Assistant[] | null): Part {
  if (!assistants) return part(label, "unread", "The list of agents can't be read.");
  const mine = assistants.filter((a) => a.provider === provider);
  const early = scaffold ? " It is an early version, not yet proven on real work." : "";
  if (!mine.length) return part(label, "off", `It is not set up here.${early}`);
  const ready = (a: Assistant) => (a.lifecycle ? a.lifecycle.readiness.ready : a.enabled && a.manifest?.core.auth.state === "ok");
  if (mine.some(ready)) return part(label, "on", `It is signed in and ready.${early}`);
  if (mine.every((a) => (a.lifecycle ? !a.lifecycle.enablement.effective : !a.enabled))) return part(label, "off", "It is switched off.");
  const auth = mine[0]!.lifecycle?.auth.state ?? mine[0]!.manifest?.core.auth.state ?? "unknown";
  return part(label, "off", WHY[auth] ?? "It is not ready.");
}

/** Shown when the plane's own catalogue can't be read, so the layer is not empty. */
const KNOWN_DRIVERS = ["Claude Code", "Codex", "Codex via OpenRouter", "Cursor CLI", "Bedrock AgentCore"];

export const LAYER_NAMES = ["Shell", "Kernel", "Drivers", "Services"] as const;
export type LayerName = (typeof LAYER_NAMES)[number];

export function layerParts(layer: LayerName, read: PlaneReads): Part[] {
  const { workspace } = read;
  switch (layer) {
    case "Shell": return [
      part("Missions", "on", "You say what you want done, and follow it as a chat."),
      part("Ideas", "on", "A thought waits here until it is clear enough to start."),
      part("Scheduled", onOff(workspace?.scheduler?.enabled), "Missions that run at a time you set."),
      apps(read.apps),
      part("Overview", "on", "Every mission at a glance, as an orbit or as tubes of light."),
      part("aos command line", "on", "The same missions from a terminal."),
      part("Phone app", "on", "This site, installed on your phone's home screen."),
      part("Phone alerts", "apart", "A message when a mission needs you. This page can't see whether it runs."),
      part("Claude on your phone", "apart", "A connector that lets Claude start and read missions. This page can't see whether it runs."),
    ];
    case "Kernel": return [
      part("Router", "on", "Picks an agent for each mission and tells you why."),
      part("Model by task size", "on", `Small, safe work goes to a lighter model.${workspace?.routing ? workspace.routing.appliesEffort ? " Harder work also gets more effort." : " Effort is planned, but not applied here." : ""}`),
      part("Model by scores", "trial", "Notes which model the scores would pick. It changes nothing by itself."),
      part("Splitting", "on", "A big mission can become parts. You approve the plan first."),
      part("Second-agent review", "on", "Another agent can check finished work and send it back to be fixed."),
      part("Approvals", "on", "An agent asks you before a risky step."),
      part("Handing over", onOff(workspace?.failover?.auto), "When an agent stops on a limit, another one can go on."),
      part("Scheduler", onOff(workspace?.scheduler?.enabled), "Wakes missions that wait for a time, a limit or another mission."),
      part("Composer", onOff(workspace?.composer?.enabled), "Gives each run the skills and context that fit it."),
      part("Autopilot", read.autopilot ? onOff(read.autopilot.status !== "stopped") : "unread", "Works through a list by itself in hours you book. Merging stays with you."),
    ];
    case "Drivers": return read.catalog
      ? read.catalog.runtimes.filter((r) => r.provider !== "fake").map((r) => driver(r.provider, r.label, r.maturity === "scaffold", read.assistants))
      : KNOWN_DRIVERS.map((name) => part(name, "unread", "The list of agents can't be read."));
    case "Services": return [
      part("Checks", "on", "What passed, failed or was skipped is kept. A skipped check is not a pass."),
      part("Checkpoints", "on", "A saved point lets a stopped mission go on."),
      part("Usage", "on", "Tokens and time of each mission, as its agent reports them."),
      part("Memory", "trial", "Marks notes that look old. You accept every change in Cockpit."),
      part("Backups", "apart", "A copy of every mission each night, when the server's timer is on."),
      part("Automatic installs", "apart", "What you merge goes live after its checks pass, when the server's timer is on."),
      part("Total cost", "planned", "Each mission shows its own cost. There is no total yet."),
    ];
  }
}

export const HELPER_NAMES = ["Operator", "Composer", "Kernel", "Harness", "Autopilot", "Around you"] as const;
export type HelperName = (typeof HELPER_NAMES)[number];

/** What each part of the system does that you would do by hand, in the order a mission meets them. The states follow the same rule. */
export function helperParts(helper: HelperName, read: PlaneReads): Part[] {
  const { workspace } = read;
  const scheduler = onOff(workspace?.scheduler?.enabled);
  switch (helper) {
    case "Operator": return [
      part("Splitting", "on", "A big job can become parts. Nothing is created until you approve the plan."),
      part("Who should review", "on", "Says when a second agent is worth it, such as for sign-in or stored data."),
      part("Model by task size", "on", "Small, safe work goes to a lighter model, and the strong one is kept for the rest."),
      part("Estimate", "on", "Shows the time and tokens to expect, from earlier runs like this one."),
    ];
    case "Composer": {
      const on = onOff(workspace?.composer?.enabled);
      return [
        part("Fitting skills", on, "Adds the skills and tools that match the job, from the list you keep in Cockpit."),
        part("Context", on, "Adds the notes a run needs, up to a limit, so they don't crowd out the work."),
        part("Limits first", on, "Fixes what a run may do before it starts. From there it can only get stricter."),
        part("Kept recipe", on, "Saves exactly what each run was given, so you can check it later."),
      ];
    }
    case "Kernel": {
      const agents = ([["anthropic", "Claude Code"], ["openai", "Codex"]] as const).map(([id, label]) => driver(id, label, false, read.assistants));
      const missing = agents.filter((a) => a.state === "off").map((a) => a.name);
      return [
        part("Choosing the agent", "on", "Picks the agent for each mission, and tells you why."),
        part("Second reader", agents.some((a) => a.state === "unread") ? "unread" : onOff(!missing.length),
          `You approve once, and another vendor's agent reviews the finished work.${missing.length ? ` It needs Claude Code and Codex, and ${missing.join(" and ")} can't work here now.` : ""}`),
        part("Hitting a limit", onOff(workspace?.failover?.auto), "Another agent can go on from the last saved point."),
        part("Coming back later", scheduler, "A mission waits for a limit to reset, and goes on by itself."),
        part("One after another", scheduler, "A mission can wait until another one is done."),
        part("Side by side", "on", "Several agents can try the same job, and you pick the result. It needs two that can take it."),
      ];
    }
    case "Harness": return [
      part("Its own copy", "on", "Each mission on a repository works in a copy, so two agents never change the same folder."),
      part("Asking first", "on", "An agent stops and asks you before a risky step."),
      part("Proof", "on", "Your checks run at the end. The result stays with the mission, and so does what was skipped."),
      part("Time limit", "on", "A run that takes too long is stopped."),
      part("After a restart", "on", "If the server stops in the middle, the mission keeps its last saved point and waits for you."),
      part("Hidden secrets", "on", "Known kinds of passwords and keys are hidden before anything is saved."),
    ];
    case "Autopilot": {
      const on = read.autopilot ? onOff(read.autopilot.status !== "stopped") : "unread";
      return [
        part("Booked hours", on, "Starts work only in the hours you book, with a limit on how much."),
        part("Your list", on, "Takes one item at a time from the list in your repository."),
        part("Drafts only", on, "Opens a draft for you to read. Merging stays with you."),
        part("Morning report", on, "Says what was finished, what stopped, and why."),
      ];
    }
    case "Around you": return [
      part("One history", "on", "Every agent's goals, answers and approvals, in one place."),
      part("Usage", "on", "Tokens and time of each mission, whichever agent did it."),
      part("Scheduled", scheduler, "Missions that start at times you set."),
      part("Phone app", "on", "The same site, installed on your phone's home screen."),
      part("Phone alerts", "apart", "A message when a mission needs you. This page can't see whether it runs."),
      apps(read.apps),
    ];
  }
}
