export const MISSION_IDEA_STAGES = ["idea", "needs_clarification", "ready_to_plan"] as const;
export type MissionIdeaStage = typeof MISSION_IDEA_STAGES[number];

export interface MissionIdeaDraft {
  title: string;
  goal: string;
  success: string;
  question: string;
  referenceUrl: string;
  stage: MissionIdeaStage;
}

export interface MissionIdea extends MissionIdeaDraft {
  id: string;
  revision: number;
  updatedAt: string;
}

/** The idea revision loaded into the composer, even if the draft was edited before creation. */
export interface MissionIdeaSource {
  ideaId: string;
  revision: number;
}

export interface MissionIdeaTaskLink extends MissionIdeaSource {
  taskId: string;
  goal: string;
}

/** Revision 0 creates a draft at a client-generated UUID. Positive revisions edit it. */
export interface SaveMissionIdea extends MissionIdeaDraft {
  expectedRevision: number;
}

/** Read-only projection of a saved idea. This does not allocate a mission ID. */
export function previewMissionIdea(idea: MissionIdea) {
  return {
    ideaId: idea.id,
    revision: idea.revision,
    stage: idea.stage,
    title: idea.title,
    goal: idea.goal,
    success: idea.success.trim() || null,
    question: idea.question.trim() || null,
    referenceUrl: idea.referenceUrl.trim() || null,
  };
}

export function filterMissionIdeas(
  ideas: readonly MissionIdea[],
  { stage, query }: { stage?: MissionIdeaStage; query?: string },
): MissionIdea[] {
  const search = query?.trim().normalize("NFC").toLowerCase();
  return ideas.filter(idea => {
    if (stage && idea.stage !== stage) return false;
    if (!search) return true;
    return [idea.title, idea.goal, idea.success, idea.question]
      .some(field => field.normalize("NFC").toLowerCase().includes(search));
  });
}
