/**
 * The Missions Send button's decision rules (docs/agentic-os-chat-send-plan.md, phase 0b).
 *
 * Send is "create, propose, start" in one press. It starts directly only when the plane's own answers
 * say the route can be confirmed and the run spends no metered money. Every other case stops at the
 * preview the operator already knows, with the rule that stopped it. Nothing here recomputes a route,
 * a price or a quota: each input is the plane's answer, read once.
 */
import type { TaskEstimate, TaskProposal } from "./api.js";

export type SendDecision =
  | { kind: "start"; confirm: { assistantId: string; compositionDigest: string } }
  | { kind: "preview"; reason: string };

/**
 * D2 defaults: start only on a confirmable route (an eligible assistant and a composition digest) whose
 * estimate routes to the same assistant and is billed by subscription quota or not at all. Metered API
 * spend, unknown billing, an unreadable estimate and a missing digest all stop at the preview.
 */
export function sendDecision(proposal: TaskProposal | undefined, estimate: TaskEstimate | Error | undefined): SendDecision {
  if (!proposal) return { kind: "preview", reason: "The plane did not return a route proposal, so nothing started. Review the route below." };
  if (!proposal.eligible || !proposal.assistantId) {
    return { kind: "preview", reason: "No agent can take this mission: every candidate failed a filter. The routing evidence below says why." };
  }
  const agent = proposal.assistantId;
  if (!proposal.compositionDigest) {
    return { kind: "preview", reason: `There is no composition to confirm for ${agent}, so nothing started. Review the route, then run it yourself.` };
  }
  if (!estimate || estimate instanceof Error) {
    return { kind: "preview", reason: `The cost estimate could not be read, so Send will not start a run it cannot classify. Review ${agent}'s route, then run it yourself.` };
  }
  if (estimate.routing.chosen !== agent) {
    return { kind: "preview", reason: `The estimate routed to ${estimate.routing.chosen ?? "no agent"}, not ${agent}, so nothing started. Review the route.` };
  }
  const billing = estimate.estimate.spend.billing;
  if (billing === "api") return { kind: "preview", reason: `${agent} is billed per use (metered API spend). Paid runs always stop at a preview, so nothing started.` };
  if (billing !== "subscription" && billing !== "none") {
    return { kind: "preview", reason: `${agent}'s billing is unknown, so nothing started. Review the route, then run it yourself.` };
  }
  return { kind: "start", confirm: { assistantId: agent, compositionDigest: proposal.compositionDigest } };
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
  return remembered && allowlist.includes(remembered) ? remembered : "";
}

/** The picker's choices: the plane's allowlist, plus a typed path so the picker never hides what will be sent. */
export function repoChoices(allowlist: readonly string[], current: string): string[] {
  const typed = current.trim();
  return typed && !allowlist.includes(typed) ? [...allowlist, typed] : [...allowlist];
}

/** A short name for an allowlist entry: an alias as is, a path by its last segment. */
export const repoLabel = (entry: string): string => entry.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1) || entry;
