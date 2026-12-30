/**
 * What the Tools page says about what Cockpit installed. It reads the plane's copy of Cockpit's list and adds nothing to it:
 * a fact the list does not carry (how often a tool was used, whether an update waits) is not on the page.
 */
import type { ToolAction, ToolChange, ToolPowers, ToolRegistry } from "../api.js";

export type Tool = ToolRegistry["assets"][number];
export type ToolKind = Tool["kind"];
/** The jars, in the order they stand. */
export const SHELVES: ReadonlyArray<{ kind: ToolKind; many: string; one: string }> = [
  { kind: "skill", many: "Skills", one: "Skill" },
  { kind: "plugin", many: "Plugins", one: "Plugin" },
  { kind: "agent", many: "Agents", one: "Agent" },
  { kind: "hook", many: "Hooks", one: "Hook" },
  { kind: "mcp_server", many: "MCP servers", one: "MCP server" },
  { kind: "rule", many: "Rules", one: "Rule" },
];

const FRESH_MS = 7 * 86_400_000;
export type Fresh = { word: "Added" | "Changed"; at: string };
/** The newest change of each tool in the last seven days. The list comes newest first. */
export function freshChanges(changes: readonly ToolChange[], now: number): Map<string, Fresh> {
  const fresh = new Map<string, Fresh>();
  for (const c of changes) {
    if (c.change === "removed" || fresh.has(c.asset_id) || now - Date.parse(c.observed_at) > FRESH_MS) continue;
    fresh.set(c.asset_id, { word: c.change === "added" ? "Added" : "Changed", at: c.observed_at });
  }
  return fresh;
}

export type ToolState = "off" | "fresh" | "on";
export const toolState = (tool: Pick<Tool, "id" | "enabled">, fresh: ReadonlyMap<string, Fresh>): ToolState =>
  !tool.enabled ? "off" : fresh.has(tool.id) ? "fresh" : "on";
const RANK: Record<ToolState, number> = { fresh: 0, on: 1, off: 2 };
/** One shelf: what changed lately first, what is off last. */
export const onShelf = (tools: readonly Tool[], kind: ToolKind, fresh: ReadonlyMap<string, Fresh>): Tool[] =>
  tools.filter((t) => t.kind === kind)
    .sort((a, b) => RANK[toolState(a, fresh)] - RANK[toolState(b, fresh)] || a.name.localeCompare(b.name) || (a.id < b.id ? -1 : 1));

const ASSISTANT: Record<string, string> = { claude: "Claude Code", "claude-code": "Claude Code", codex: "Codex", cursor: "Cursor", copilot: "Copilot" };
/** The assistants a tool is installed for. Cockpit has two names for Claude Code, and an id this page does not know stays as it is. */
export const assistants = (tool: Pick<Tool, "targets">): string => [...new Set(tool.targets.map((t) => ASSISTANT[t] ?? t))].join(", ");

export const ACTION: Record<ToolAction, string> = { enable: "Turn on", disable: "Turn off", remove: "Remove" };
/** What a change does, said before it is made. */
export function changeFacts(tool: Pick<Tool, "kind" | "targets" | "mcp">, action: ToolAction, keepsOn: readonly string[]): string[] {
  const stays = assistants({ targets: [...keepsOn] });
  const loses = assistants({ targets: tool.targets.filter((t) => !keepsOn.includes(t)) }) || "The agents";
  if (action === "remove") return [
    `It leaves ${assistants(tool) || "the agents"}.`,
    ...(tool.kind === "hook" ? ["A hook can be a safety check. What it stopped is no longer stopped."] : []),
    "It goes to the trash on your server, and you can put it back here.",
  ];
  if (action === "disable") return [
    `${loses} will not use it from the next session.`,
    ...(stays ? [`${stays} keeps its own copy on.`] : []),
    ...(tool.kind === "hook" ? ["A hook can be a safety check. What it stopped is no longer stopped."] : []),
  ];
  return [
    `${loses} can use it from the next session.`,
    ...(tool.mcp?.transport === "remote" ? ["It connects to an address outside."] : tool.kind === "hook" || tool.kind === "mcp_server" ? ["It runs code on your server."] : []),
  ];
}
/** What the trash calls a kind, where the shelves have another word for it. */
export const trashKind = (kind: string): string => kind === "instruction" ? "Rule" : SHELVES.find((s) => s.kind === kind)?.one ?? "Tool";
export type Powers = ToolPowers["tools"][number];

/** Two assistants can each have a tool of the same name. Only then the name says whose it is. */
export const toolLabel = (tool: Tool, shelf: readonly Tool[]): string =>
  shelf.some((t) => t !== tool && t.name === tool.name) ? `${tool.name} (${assistants(tool) || tool.nativeKind})` : tool.name;

const hostOf = (url: string | undefined): string | null => {
  try { return url ? new URL(url).host || null : null; } catch { return null; }
};

/** The app a tool came with. Cockpit lists each installed app twice here: its skill and its MCP server. */
export function appOf(tool: Tool): string | null {
  const manifest = (tool.installedAgent as { manifest?: { name?: unknown } } | undefined)?.manifest;
  return typeof manifest?.name === "string" ? manifest.name : null;
}

/** How far a tool goes, or null for text that an agent only reads. */
export function toolReach(tool: Tool): string | null {
  if (tool.mcp?.transport === "remote") return `Connects to ${hostOf(tool.mcp.url) ?? "an address outside"}`;
  if (tool.kind === "mcp_server" || tool.kind === "hook") return "Runs code on your server";
  return tool.kind === "plugin" ? "Can run code on your server" : null;
}

const ORIGIN: Record<string, string> = { proposal: "A proposal you accepted", library: "Your shared library", manual: "Added by hand" };
export const toolOrigin = (tool: Pick<Tool, "lineage">): string | null =>
  [ORIGIN[tool.lineage.origin], hostOf(tool.lineage.sourceUrl)].filter(Boolean).join(", ") || null;

const count = (n: number) => `${n} ${n === 1 ? "tool" : "tools"}`;
export function toolsHeadline(view: Pick<ToolRegistry, "enabled" | "observedAt" | "assets"> | undefined, failed: boolean): string {
  if (!view) return failed ? "Tools can’t be read." : "Reading tools…";
  if (!view.observedAt) return view.enabled ? "Nothing read from Cockpit yet." : "Cockpit is not connected.";
  const all = view.assets.length;
  if (!all) return "No tools yet.";
  const on = view.assets.filter((t) => t.enabled).length;
  if (on === all) return all === 1 ? "One tool, and it is on." : `All ${count(all)} are on.`;
  return on ? `${on} of ${count(all)} ${on === 1 ? "is" : "are"} on.` : all === 1 ? "One tool, and it is off." : `All ${count(all)} are off.`;
}

/** Why the last read of Cockpit failed, in words. The plane's own codes stay in its log. */
export function failureText(reason: string): string {
  if (reason === "unreachable" || reason === "timeout") return "Cockpit did not answer.";
  if (reason === "token_file_missing") return "This server has no key for Cockpit.";
  if (reason === "token_file_unsafe" || reason === "unauthenticated") return "Cockpit’s key on this server does not work.";
  return "Cockpit answered in a way this version can’t read.";
}

/** Beads in a jar: smaller when there are many, and the number under the jar counts all of them. */
export function beadLayout(n: number): { size: number; perRow: number; shown: number } {
  const [size, rows] = n <= 20 ? [16.5, 5] : n <= 48 ? [11, 8] : [8, 11];
  const perRow = Math.floor(66 / size);
  return { size, perRow, shown: Math.min(n, perRow * rows) };
}
