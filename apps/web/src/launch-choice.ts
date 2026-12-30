import type { RoutingExplanation } from "./api.js";
import { agentName } from "./shell/chat-turn.js";

/** A model alias or ID as a person says it: `opus` is "Opus"; a full ID stays as it is. */
export const modelName = (model: string): string => /^(opus|sonnet|haiku|fable)$/i.test(model) ? model[0]!.toUpperCase() + model.slice(1).toLowerCase() : model;

/**
 * Who would run a mission, in one line, before it starts. `headline` names only what the start really fixes.
 * `note` says what the agent decides for itself, with what its recent runs used when they agree: an
 * expectation, never a promise. Null when nothing is left open.
 */
export function launchChoice(explanation: RoutingExplanation, assistantId: string, model: string | null, appliesEffort: boolean): { headline: string; note: string | null } {
  const who = agentName(assistantId);
  const recommendation = explanation.modelRecommendation;
  const planned = recommendation?.effortPlan?.choices.find(c => c.assistantId === assistantId);
  const size = explanation.taskSize;
  // Another model than the clear rule's means that something outranked it.
  const clear = model && explanation.taskClear?.choice?.selector === model && explanation.chosen === assistantId ? explanation.taskClear.choice : undefined;
  // Only a workspace pin, a planned level the plane hands to Claude Code, or a level that belongs to the
  // model its size chose, reaches the run.
  const effort = appliesEffort && clear ? clear.effort
    : appliesEffort && model && size?.effort && size.selector === model && explanation.chosen === assistantId ? size.effort
    : planned?.basis === "workspace-config" || (appliesEffort && planned?.basis === "profile-rule" && planned.ladder === "claude-code")
    ? planned.effort ?? null : null;
  const observed = model ? recommendation?.candidates.find(c => c.assistantId === assistantId && c.selector === model)?.identity.effort : undefined;
  const usual = observed?.basis === "observed-effort" ? observed.value : null;
  const headline = [who, model ? modelName(model) : null, effort ? `${effort} effort` : null].filter(Boolean).join(" · ");
  // The person sees another model than usual, so say why.
  const small = clear?.step === "first" ? `Clear task, so ${modelName(clear.selector)} tries first. If the checks fail, ${modelName(clear.next?.selector ?? "a stronger model")} takes over.`
    : clear ? `The checks failed on the first try, so ${modelName(clear.selector)} takes over.`
    : model && size?.selector === model ? `${size.small ? "Small, low-risk" : size.size === "hard" ? "Hard" : "Normal"} task, so it runs on ${modelName(model)}.` : null;
  const open = [model ? null : "model", effort ? null : "effort"].filter(Boolean).join(" and ");
  if (!open) return { headline, note: small };
  return { headline, note: `${small ? `${small} ` : ""}${who} picks the ${open} when it starts.${!effort && usual ? ` Its recent runs used ${usual} effort.` : ""}` };
}
