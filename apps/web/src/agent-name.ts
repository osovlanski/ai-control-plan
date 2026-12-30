/** An agent's everyday name; the exact assistant id is on the Agent tab. */
export function agentName(assistantId: string | null | undefined): string {
  const id = (assistantId ?? "").toLowerCase();
  if (id.includes("claude")) return "Claude";
  if (id.includes("codex")) return "Codex";
  if (id.includes("cursor")) return "Cursor";
  return assistantId || "Agent";
}
