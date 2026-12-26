import type { MissionIdea, MissionIdeaStage } from "@agent-plane/core";

/** The one press that moves an idea closer. A ready idea has none: it starts a mission instead. */
export const NEXT_STAGE: Record<MissionIdeaStage, { stage: MissionIdeaStage; words: string } | null> = {
  idea: { stage: "needs_clarification", words: "Think it through" },
  needs_clarification: { stage: "ready_to_plan", words: "It’s clear now" },
  ready_to_plan: null,
};

/** Which of the pictures an idea gets. It follows the id, so an idea keeps its folds while it moves and is edited. */
export function ideaLook(id: string): { look: "a" | "b"; flip: boolean } {
  let sum = 0;
  for (const char of id) sum += char.charCodeAt(0);
  return { look: sum & 1 ? "b" : "a", flip: (sum & 2) > 0 };
}

const WORDS = ["No", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine"];
export function ideasHeadline(ideas: readonly Pick<MissionIdea, "stage">[] | null, failed: boolean): string {
  if (!ideas) return failed ? "Ideas can’t be read." : "Mission ideas";
  if (ideas.length === 0) return "No ideas yet.";
  const ready = ideas.filter(idea => idea.stage === "ready_to_plan").length;
  if (ready === 0) return "Nothing is ready yet.";
  return `${WORDS[ready] ?? ready} ${ready === 1 ? "idea is" : "ideas are"} ready.`;
}
