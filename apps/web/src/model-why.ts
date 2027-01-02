import type { ModelReadout, RoutingExplanation, TaskDetail } from "./api.js";
import { modelIdentityView } from "./orbital.js";
import { agentName } from "./shell/chat-turn.js";

/** A model alias or ID as a person says it: `opus` is "Opus"; a full ID stays as it is. */
export const modelName = (model: string): string => /^(opus|sonnet|haiku|fable)$/i.test(model) ? model[0]!.toUpperCase() + model.slice(1).toLowerCase() : model;

/** Why a model was asked for. `short` stands beside the model's name; `detail` is for whoever opens the details. */
export interface ModelWhy { short: string; detail: string }

/** The rule that gave the task its size (`task-size.ts`), in words. A rule this page does not know is left out. */
const SIZE_RULES: Record<string, string> = {
  "says-small": "The request says that it is small.",
  "mechanical-edit": "It asks for a mechanical edit, such as fixing a typo.",
  "text-only": "It changes only text.",
  "plain-question": "It is a plain question.",
  "one-named-file": "It names a single file.",
  "quality-profile": "Best quality was asked for, so it does not count as small.",
  "long-request": "The request is too long to count as small.",
  "high-risk": "The request names a high-risk action.",
  "sensitive-area": "It touches a sensitive area, such as sign-in, data or releases, so it does not count as small.",
  "wide-or-hard": "Its words point to wide work, so it does not count as small.",
  "several-jobs": "It asks for more than one thing, so it does not count as small.",
  "not-shown-small": "Nothing in the request shows that it is small.",
  "hard-work": "Its words point to work that needs more thinking.",
  judged: "The size was read from what the request means.",
  "judged-high-stakes": "It looks small, but a mistake in it could be hard to undo, so it does not count as small.",
  review: "It reviews other work.",
  "checks-failed": "Checks failed on earlier work here, so it moved up one size.",
  "context-full": "An earlier run filled its context, so it moved up one size.",
  "review-asked": "A review asked for changes, so it moved up one size.",
};

const SIZES = { small: "Small, low-risk", normal: "Normal", hard: "Hard" } as const;

/** What the comparison that only observes would have asked for. Said only when it differs, because it decides nothing. */
function observed(suggestion: string | undefined, assistantId: string, model: string): string | undefined {
  if (!suggestion) return undefined;
  const own = suggestion.startsWith(`${assistantId}/`);
  const other = own ? suggestion.slice(assistantId.length + 1) : suggestion;
  return other === model ? undefined : `A comparison that only observes suggests ${modelName(other)}. It does not decide yet.`;
}

/**
 * Why this model, from the source the plane recorded. The size and the clear rule come from the routing decision,
 * and only when it chose this assistant. Null when nothing recorded says why: it is never guessed.
 * `ran` is false for a run that never said which model it used: then the line says only what was asked for.
 */
export function modelWhy(assistantId: string, selection: ModelReadout | undefined, explanation: RoutingExplanation | undefined, ran = true): ModelWhy | null {
  if (!selection) return null;
  const { selector, source } = selection;
  const who = agentName(assistantId);
  if (!selector) return source === "default" ? { short: `No model was asked for, so ${who} picks its own.`, detail: "" } : null;
  const model = modelName(selector);
  const decision = explanation?.chosen === assistantId ? explanation : undefined;
  const size = decision?.taskSize;
  const sizeWord = size && SIZES[size.size ?? (size.small ? "small" : "normal")];
  const rule = size && SIZE_RULES[size.rule];
  const clear = decision?.taskClear?.choice?.selector === selector ? decision.taskClear.choice : undefined;
  const say = (short: string, ...detail: Array<string | undefined>): ModelWhy =>
    ({ short, detail: [...detail, observed(selection.shadowSuggestion, assistantId, selector)].filter(Boolean).join(" ") });
  switch (source) {
    case "task-override": return say(`${model} was set for this mission.`);
    case "stage-override": return say(`${model} was set in the composition.`);
    case "k13-applied": return say(`${model} came out best when the models were compared for this task.`);
    case "cost-routing": return say(`${model} was chosen by the cost rule.`);
    case "account-catalog": return say(`${model} is the first configured model that this ${who} account offers.`);
    case "task-clear":
      return clear?.step === "first" ? say(`${clear.basis ? "This project has checks" : "Clear task"}, so ${model} tries first. If the checks fail, ${modelName(clear.next?.selector ?? "a stronger model")} takes over.`)
        : clear ? say(`The checks failed on the first try, so ${model} takes over.`) : say(`${model} was chosen by the clear-task rule.`);
    case "task-size":
      return size?.selector === selector ? say(ran ? `${sizeWord} task, so it runs on ${model}.` : `${sizeWord} task, so ${model} was asked for.`, rule) : say(`${model} was chosen by the size of the task.`);
    case "default":
      if (!size || size.selector) return say(`${model} is ${who}'s default model.`);
      return size.small ? say(`${model} is ${who}'s default model.`, "The task is small, but this account does not offer the lighter model for it.")
        : say(`${sizeWord} task, so it stays on ${who}'s default model, ${model}.`, rule);
    default: return null;
  }
}

type Run = Pick<TaskDetail["runs"][number], "assistant_id" | "started_at" | "modelIdentity" | "routingDecisionId">;

/** Why a run asked for its model: its own recorded source, with its bound decision. Older planes only recorded timestamps. */
export function runModelWhy(run: Run | undefined, routing: ReadonlyArray<{ id?: number; chosen: string | null; at: string; explanation: RoutingExplanation }>, observed = "Unknown"): ModelWhy | null {
  const identity = run?.modelIdentity;
  if (!run || !identity?.requestedSource) return null;
  const decision = run.routingDecisionId !== undefined
    ? routing.find(r => r.id === run.routingDecisionId && r.chosen === run.assistant_id)
    : routing.filter(r => r.chosen === run.assistant_id && Date.parse(r.at) <= Date.parse(run.started_at)).at(-1);
  return modelWhy(run.assistant_id, { selector: identity.requestedSelector, source: identity.requestedSource, shadowSuggestion: identity.shadowSuggestion }, decision?.explanation,
    modelIdentityView(identity, observed).servedKnown);
}
