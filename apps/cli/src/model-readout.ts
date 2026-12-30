import { shadowModelSuggestion, stageModelSource, type ModelReadout } from "@agent-plane/core";
import type { PreviewResponse } from "../../api/src/modules/composer/service.js";
import type { RoutingExplanation } from "../../web/src/api.js";

const sourceLabels: Record<ModelReadout["source"], string> = {
  default: "default, no selection applied",
  "task-override": "pinned by you",
  "stage-override": "pinned by you",
  "k13-applied": "K13 choice applied",
  "task-clear": "clear task",
  "task-size": "small, low-risk task",
  "cost-routing": "selected by cost routing",
  "account-catalog": "selected from the account catalog",
  unrecorded: "source unavailable",
};

export function modelLines(selection?: ModelReadout): string[] {
  if (!selection) return [];
  return [
    `Model: ${selection.selector ?? "assistant default"} (${sourceLabels[selection.source] ?? sourceLabels.unrecorded})`,
    ...(selection.shadowSuggestion ? [`K13 suggests ${selection.shadowSuggestion} (shadow, not applied)`] : []),
  ];
}

/** Format older planes' routing explanations when they have no structured model readout. */
export function routeModelSelection(explanation: RoutingExplanation & { modelSelection?: ModelReadout }): ModelReadout {
  if (explanation.modelSelection) return explanation.modelSelection;
  const rec = explanation.modelRecommendation;
  const applied = rec?.applied?.selector;
  const pinned = rec?.execution?.decidedBy === "operator-override" ? rec.execution.requestedModelSelector : undefined;
  return {
    selector: pinned ?? applied ?? null,
    source: pinned ? "task-override" : applied ? "k13-applied" : "default",
    shadowSuggestion: shadowModelSuggestion(rec),
  };
}

export function compositionModelSelection(preview: PreviewResponse): ModelReadout | undefined {
  if (preview.modelSelection) return preview.modelSelection;
  const selector = preview.specDraft?.model.primary.id;
  if (!selector) return undefined;
  const stage = preview.decision.stages.find(s => s.stage === "harness_model");
  const source = stageModelSource(stage?.why, selector);
  return {
    selector,
    source: source === "manifest-first" ? "default" : source === "intent-override" ? "task-override" : source ?? "unrecorded",
  };
}
