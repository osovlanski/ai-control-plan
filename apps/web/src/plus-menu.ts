/** What the + menu offers and how a pick reaches the plane. Nothing here chooses an agent or attaches an app: the plane does. */
import type { DraftComposition, InstalledApp, RoutingExplanation, TaskSummary } from "./api.js";
import { repoLabel, type MentionTarget, type SendDecision } from "./chat-send.js";
import { whenWords } from "./shell/day-clock.js";
import { agentName } from "./shell/chat-turn.js";

/** The routing profiles as a person reads them. The three last ones go by what earlier runs measured. */
export const PROFILES = [
  { id: "auto", name: "Automatic", about: "Agentic OS picks who fits the mission" },
  { id: "preserve-quota", name: "Save my quota", about: "Whoever has the most left" },
  { id: "fastest", name: "Fastest", about: "By how long past runs took" },
  { id: "best-quality", name: "Best quality", about: "By how past runs turned out" },
  { id: "lowest-tokens", name: "Fewest tokens", about: "By what past runs used" },
] as const;

export const profileName = (id: string): string => PROFILES.find(p => p.id === id)?.name ?? id.replaceAll("-", " ");

/** An agent by its product's name, or by its own ID when two of them would read the same. */
export function agentChoice(id: string, agents: readonly MentionTarget[]): string {
  const name = agentName(id);
  return agents.filter(a => a.enabled && agentName(a.id) === name).length > 1 ? id : name;
}

/** The lines of the box, as the mission gets them. */
export const limitLines = (text: string): string[] => text.split("\n").map(line => line.trim()).filter(Boolean);

/** An app the person asked for by name. */
export type AskedApp = Pick<InstalledApp, "id" | "name">;
export const appLabel = (app: Pick<InstalledApp, "name">): string => app.name.replace(/\s+agent$/i, "");

/** Why an app can't be picked now, or null when missions can use it. */
export function appOff(app: Pick<InstalledApp, "enabled" | "pinned" | "runtimes">): string | null {
  if (!app.enabled) return "Off. Turn it on in Apps.";
  if (!app.pinned) return "This version is not approved yet. See Apps.";
  return app.runtimes.length ? null : "No agent here can run it.";
}

/** The plane brings an app in when the request names it, so the ask is the last line of the request. The first line stays the title. */
export const withApp = (goal: string, app: AskedApp | null): string => app ? `${goal}\n\nUse the ${appLabel(app)} agent.` : goal;

/** A mission that would run without the app it was asked to use stops at the preview. Never a silent run without it. */
export function appDecision(app: AskedApp | null, composition: Pick<DraftComposition, "specDraft"> | null, explanation: Pick<RoutingExplanation, "chosen">): SendDecision | undefined {
  if (!app || (composition?.specDraft?.assets.skills.some(skill => skill.id === `installed.skill:${app.id}`) &&
    composition.specDraft.assets.mcp_servers.some(server => server.id === `installed.${app.id}.server`))) return undefined;
  return { kind: "preview", reason: `You asked for ${appLabel(app)}, and ${explanation.chosen ? `on ${agentName(explanation.chosen)} this mission` : "this mission"} would run without it, so nothing started. Choose another agent or remove the app in the + menu.` };
}

/** When a repository was last used, from the missions already on screen. An alias stands for the path that ends with it, as in `threadRepo`. */
export function lastMission(entry: string, tasks: readonly Pick<TaskSummary, "repoPath" | "createdAt">[], now: number): string | undefined {
  const at = tasks.filter(t => t.repoPath && (t.repoPath === entry || repoLabel(t.repoPath) === entry)).map(t => t.createdAt).sort().at(-1);
  return at && !Number.isNaN(Date.parse(at)) ? `Last mission ${whenWords(at, now)}` : undefined;
}
