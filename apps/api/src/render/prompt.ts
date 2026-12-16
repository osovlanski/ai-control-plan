import type { TaskEnvelope } from "@agent-plane/core";

/**
 * Renders the initial prompt for a fresh run from the TaskEnvelope.
 * (The handoff variant, which adds prior progress/decisions/diff context,
 * lands in Phase 2.)
 */
export function renderTaskPrompt(envelope: TaskEnvelope, conversationDigest?: string | null): string {
  const parts: string[] = [envelope.goal.trim()];
  // conversation-v1: a follow-up mission is told what the thread already did. The plane built and
  // redacted this digest when the mission was created; it is context, not an instruction.
  if (conversationDigest) {
    parts.push("", "This is a follow-up in an ongoing conversation. Use the earlier missions as context; the request above is what to do now.", conversationDigest);
  }
  if (envelope.constraints.length > 0) {
    parts.push("", "Constraints (must hold):", ...envelope.constraints.map((c) => `- ${c}`));
  }
  if (envelope.repository) {
    parts.push(
      "",
      `You are working in a dedicated git worktree on branch ${envelope.repository.branch}.`,
      "Commit your work with clear messages as you complete logical steps.",
    );
  }
  parts.push(
    "",
    "When you finish, summarize: what was completed, what (if anything) remains, and any decisions you made along the way.",
  );
  return parts.join("\n");
}
