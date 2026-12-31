/**
 * The Missions Send button's decision rules (docs/agentic-os-chat-send-plan.md, phase 0b).
 *
 * Send is "preview, create, start" in one press, and a send that stops has created nothing. It starts directly only when the plane's own answers
 * say the route can be confirmed and the run spends no metered money. Every other case stops at the
 * preview the operator already knows, with the rule that stopped it. Nothing here recomputes a route,
 * a price or a quota: each input is the plane's answer, read once.
 */
import type { MissionPreview } from "./api.js";

export type SendDecision =
  | { kind: "start"; confirm: { assistantId: string; compositionDigest: string } }
  | { kind: "preview"; reason: string };

type Previewed = Pick<MissionPreview, "explanation" | "composition" | "estimate">;

/**
 * D2 defaults: start only on a confirmable route (an eligible assistant and a composition digest) whose
 * estimate routes to the same assistant and is billed by subscription quota or not at all. Metered API
 * spend, unknown billing and a missing digest all stop at the preview.
 */
export function sendDecision({ explanation, composition, estimate }: Previewed): SendDecision {
  const agent = explanation.chosen;
  if (!agent) return { kind: "preview", reason: "No agent can take this mission: every candidate failed a filter. The routing evidence below says why." };
  if (!composition?.compositionDigest) {
    return { kind: "preview", reason: `There is no composition to confirm for ${agent}, so nothing started. Review the route, then run it yourself.` };
  }
  if (estimate.routing.chosen !== agent) {
    return { kind: "preview", reason: `The estimate routed to ${estimate.routing.chosen ?? "no agent"}, not ${agent}, so nothing started. Review the route.` };
  }
  const billing = estimate.estimate.spend.billing;
  if (billing === "api") return { kind: "preview", reason: `${agent} is billed per use (metered API spend). Paid runs always stop at a preview, so nothing started.` };
  if (billing !== "subscription" && billing !== "none") {
    return { kind: "preview", reason: `${agent}'s billing is unknown, so nothing started. Review the route, then run it yourself.` };
  }
  return { kind: "start", confirm: { assistantId: agent, compositionDigest: composition.compositionDigest } };
}

/** One logical Send: the create key, and the start key derived from it, both kept until the request settles. */
export const startKeyFor = (sendKey: string) => `${sendKey}:start`;
export const newSendKey = (): string =>
  globalThis.crypto?.randomUUID?.() ?? `send-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;

export type ComposerKeyAction = "send" | "preview" | "newline" | "none";

/** D1 default: Enter sends, Shift+Enter is a new line, Ctrl/⌘+Enter previews only. An IME composition is never a send. */
export function composerKey(e: { key: string; shiftKey: boolean; ctrlKey: boolean; metaKey: boolean; isComposing?: boolean }): ComposerKeyAction {
  if (e.key !== "Enter" || e.isComposing) return "none";
  if (e.ctrlKey || e.metaKey) return "preview";
  if (e.shiftKey) return "newline";
  return "send";
}

/** Where the last chosen repository is remembered, in this browser only. It is a preference, never a permission. */
export const LAST_REPO_KEY = "aos.chat.repo";

/**
 * The repository a fresh composer starts on: the one Send last used, while the plane still allows it.
 * Never a guess: with nothing remembered the composer starts with no repository, as it always has.
 */
export function initialRepo(allowlist: readonly string[], remembered: string | null): string {
  return remembered && allowlist.includes(remembered) && remembered !== questionRepo(allowlist) ? remembered : "";
}

/** The empty repository some workspaces keep for questions that are not about code. The composer calls it "no repository". */
export const isChatRepo = (path: string) => repoLabel(path).toLowerCase() === "chat";

/** Where a message with no repository runs, when this workspace has a place for it. The person never has to pick it. */
export const questionRepo = (allowlist: readonly string[]): string | undefined => allowlist.find(isChatRepo);

/** The picker's choices: the plane's allowlist, plus a typed path so the picker never hides what will be sent. */
export function repoChoices(allowlist: readonly string[], current: string): string[] {
  const typed = current.trim();
  const entries = allowlist.filter(entry => entry !== questionRepo(allowlist));
  return typed && !entries.includes(typed) ? [...entries, typed] : entries;
}

/** A short name for an allowlist entry: an alias as is, a path by its last segment. */
export const repoLabel = (entry: string): string => entry.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1) || entry;

/**
 * The repository a chat's next message uses: the earlier mission's own, when it is still an allowlist
 * entry. The remote listener lists aliases, not paths, so a path matches an alias by its last segment.
 * Anything else is "" (no repository) rather than a guess.
 */
export function threadRepo(allowlist: readonly string[], repoPath: string | null): string {
  if (!repoPath || isChatRepo(repoPath)) return "";
  if (allowlist.includes(repoPath)) return repoPath;
  const matches = allowlist.filter(entry => repoLabel(entry) === repoLabel(repoPath));
  return matches.length === 1 ? matches[0]! : "";
}

/** This chat was about code whose repository is gone or ambiguous here. Its next message must not pass for a question about nothing. */
export const lostRepo = (allowlist: readonly string[], repoPath: string | null): boolean =>
  !!repoPath && !isChatRepo(repoPath) && threadRepo(allowlist, repoPath) === "";

/** Missions that cannot take input any more: a new message continues the chat as a new mission (D5a). */
export const FINISHED_STATES: ReadonlySet<string> = new Set(["COMPLETED", "FAILED", "CANCELLED"]);

/** What a composer needs to know about an assistant to resolve a mention: the plane's own id, provider and switch. */
export interface MentionTarget { id: string; provider: string; enabled: boolean; ownSandbox?: boolean }

/** Friendly names for a provider's own CLI. Codex via OpenRouter is metered, so it answers only to its exact id. */
const ALIASES: Readonly<Record<string, string>> = Object.freeze({ claude: "anthropic", codex: "openai", cursor: "cursor" });

export type Mention =
  | { kind: "none"; goal: string }
  | { kind: "agent"; goal: string; assistantId: string; mention: string }
  | { kind: "error"; message: string };

/**
 * Phase 3 (D-mention defaults): a LEADING `@name` asks for one agent for this message only. `name` is an
 * assistant id, or `claude` / `codex` / `cursor` for the one enabled assistant of that provider. The mention is
 * stripped from the goal and sent as the task's `overrides.assistantId`; the router then either chooses
 * exactly that agent or chooses nobody (`user-override`, "override target failed hard filters"), so a
 * mention can never quietly run somewhere else. A mention anywhere but the start is ordinary text.
 */
export function parseMention(text: string, assistants: readonly MentionTarget[]): Mention {
  const match = /^\s*@([A-Za-z0-9][A-Za-z0-9._-]{0,63})(?=\s|$)\s*([\s\S]*)$/.exec(text);
  if (!match) return { kind: "none", goal: text };
  const [, name, rest] = match as unknown as [string, string, string];
  const goal = rest.trim();
  const exact = assistants.find(a => a.id === name);
  const provider = ALIASES[name.toLowerCase()];
  const matches = exact ? [exact] : provider ? assistants.filter(a => a.provider === provider && a.enabled) : [];
  if (matches.length === 0) {
    const known = assistants.map(a => `@${a.id}`);
    return { kind: "error", message: `No agent is called @${name}. Use ${["@claude", "@codex", ...known].join(", ")}, or no mention for automatic routing.` };
  }
  if (matches.length > 1) {
    return { kind: "error", message: `@${name} matches ${matches.map(a => a.id).join(" and ")}. Name one: ${matches.map(a => `@${a.id}`).join(" or ")}.` };
  }
  if (!goal) return { kind: "error", message: `Say what @${name} should do after the mention.` };
  return { kind: "agent", goal, assistantId: matches[0]!.id, mention: name };
}

/** Codex in its own sandbox, with approvals (`codex-profile-v1`), that this workspace did not set up for the agent user. */
export const sandboxedOnMainUser = (a: { provider: string; manifest: { harness?: { provisioningContractVersion?: string; agentUser?: boolean } } | null }): boolean =>
  a.provider === "openai" && a.manifest?.harness?.provisioningContractVersion === "codex-profile-v1" && a.manifest.harness.agentUser !== true;

/**
 * Whether Send asks for the restricted agent user. Always, where the workspace has one, except for a Codex the
 * person named that can only run as the main user (itay, 2026-12-31). Automatic routing never gets the exception,
 * and neither does an entry without the sandbox: the plane still refuses that one.
 */
export const sendsAsAgentUser = (agentLane: boolean, asked: string, agents: readonly MentionTarget[]): boolean =>
  agentLane && agents.find(a => a.id === asked)?.ownSandbox !== true;

/**
 * A requested agent the plane did not choose stops at the preview with the plane's own filter reasons, e.g.
 * "cannot launch as the agent user" for a Codex entry without its own sandbox. Never a silent switch to another agent.
 */
export function mentionDecision(requested: string, explanation: Previewed["explanation"]): SendDecision | undefined {
  if (explanation.chosen === requested) return undefined;
  const failures = explanation.candidates.find(c => c.assistantId === requested)?.filterFailures ?? [];
  return {
    kind: "preview",
    reason: `You asked for ${requested}, and it can't take this mission${failures.length ? `: ${failures.join("; ")}` : ""}. Nothing started, and no other agent was used in its place.`,
  };
}
