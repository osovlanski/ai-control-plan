import type { ModelReadout, RoutingExplanation } from "./api.js";
import { modelName, modelWhy } from "./model-why.js";
import { agentName } from "./shell/chat-turn.js";

/** Without a revision the CLI picks its own default. Project only the winning rule for this target. */
export function routeSelector(route: RoutingExplanation, assistant: string): string | null {
  if (route.chosen !== assistant) return null;
  const selection = route.modelSelection;
  if (selection) return selection.source === "default" || selection.source === "unrecorded" ? null : selection.selector;
  return route.taskClear?.choice?.selector ?? route.taskSize?.selector ?? null;
}

/**
 * Who would run a mission, in one line, before it starts. `headline` names only what the start really fixes.
 * `note` says why that model, then what the agent decides for itself, with what its recent runs used when they agree: an
 * expectation, never a promise. `why` is the longer reason, for the details. `selection` is the plane's own record of
 * which rule chose the model; without one (an older plane) only the size and the clear rule can say why.
 */
export function launchChoice(explanation: RoutingExplanation, assistantId: string, model: string | null, appliesEffort: boolean, selection?: ModelReadout): { headline: string; note: string | null; why: string | null } {
  const who = agentName(assistantId);
  const recommendation = explanation.modelRecommendation;
  const planned = recommendation?.effortPlan?.choices.find(c => c.assistantId === assistantId);
  const size = explanation.taskSize;
  // Another model than the clear rule's means that something outranked it.
  const clear = (!selection || selection.source === "task-clear") && model && explanation.taskClear?.choice?.selector === model && explanation.chosen === assistantId ? explanation.taskClear.choice : undefined;
  // Only a workspace pin, a planned level the plane hands to Claude Code, or a level that belongs to the
  // model its size chose, reaches the run.
  const effort = appliesEffort && clear ? clear.effort
    : appliesEffort && (!selection || selection.source === "task-size") && model && size?.effort && size.selector === model && explanation.chosen === assistantId ? size.effort
    : planned?.basis === "workspace-config" || (appliesEffort && planned?.basis === "profile-rule" && planned.ladder === "claude-code")
    ? planned.effort ?? null : null;
  const observed = model ? recommendation?.candidates.find(c => c.assistantId === assistantId && c.selector === model)?.identity.effort : undefined;
  const usual = observed?.basis === "observed-effort" ? observed.value : null;
  const headline = [who, model ? modelName(model) : null, effort ? `${effort} effort` : null].filter(Boolean).join(" · ");
  const source = selection?.source ?? (clear ? "task-clear" : size?.selector === model ? "task-size" : "unrecorded");
  const reason = model ? modelWhy(assistantId, { ...selection, selector: model, source }, explanation) : null;
  const why = [reason?.short, reason?.detail, effort && !clear ? effortWhy(recommendation?.effortPlan, planned?.basis, effort) : ""].filter(Boolean).join(" ") || null;
  const open = [model ? null : "model", effort ? null : "effort"].filter(Boolean).join(" and ");
  if (!open) return { headline, note: reason?.short ?? null, why };
  return { headline, why, note: `${reason ? `${reason.short} ` : ""}${who} picks the ${open} when it starts.${!effort && usual ? ` Its recent runs used ${usual} effort.` : ""}` };
}

/** Why the start fixes this effort, from the rule the plan recorded. */
function effortWhy(plan: { profile?: string; rule?: string } | undefined, basis: string | undefined, effort: string): string {
  if (basis === "workspace-config") return `The workspace settings fix the effort at ${effort}.`;
  if (!plan?.profile) return "";
  if (plan.profile !== "auto") return `The effort follows the ${plan.profile.replaceAll("-", " ")} profile.`;
  return plan.rule?.includes("outweighs") ? "The request asks for speed or low cost, so the effort is low." : "The effort follows the size of the task.";
}
