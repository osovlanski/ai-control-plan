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

/** What Agentic OS takes off your hands, next to moving work between the tools yourself. Its states follow the same rule. */
export function handParts(read: PlaneReads): Part[] {
  const { workspace } = read;
  const agents = ([["anthropic", "Claude Code"], ["openai", "Codex"]] as const).map(([id, label]) => driver(id, label, false, read.assistants));
  const missing = agents.filter((a) => a.state === "off").map((a) => a.name);
  return [
    part("Second reader", agents.some((a) => a.state === "unread") ? "unread" : onOff(!missing.length),
      `You approve once, and another vendor's agent reviews the finished work.${missing.length ? ` It needs Claude Code and Codex, and ${missing.join(" and ")} can't work here now.` : ""}`),
    part("Choosing the agent", "on", "By hand you decide each time. Here the router picks the agent and the model, and tells you why."),
    part("Its own copy", "on", "By hand two tools can change the same folder. Here each mission on a repository works in a copy of its own."),
    part("Proof", "on", "By hand, what passed is somewhere in a chat. Here it stays with the mission, and so does what was skipped."),
    part("One history", "on", "By hand each tool keeps its own. Here every agent's goals, answers and approvals are in one place."),
    part("Hitting a limit", onOff(workspace?.failover?.auto), "By hand you move the work to another tool. Here another agent can go on from the last saved point."),
    part("Coming back later", onOff(workspace?.scheduler?.enabled), "By hand you return when a limit resets. Here the mission waits, and goes on by itself."),
  ];
}
