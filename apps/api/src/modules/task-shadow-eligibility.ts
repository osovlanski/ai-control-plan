export const TASK_SHADOW_GOAL_LIMIT = 2000;

export function hasHebrewGeneralGoal(goal: string, kind: string | null): kind is "general" {
  return kind === "general" && /\p{Script=Hebrew}/u.test(goal);
}
