/**
 * The preview of a mission nobody has created (API 2.57). It answers what a create followed by a compose, an
 * estimate and a plan would say, over a row that exists only in memory: no task, routing decision, composition
 * attempt or reservation is written, and no provider is called.
 *
 * `draftId` is the id the mission will have. The composition and plan digests are computed over it, so a create
 * that sends it back can be started, or split, on exactly the digests the person read. Reading the preview again
 * mints a new id; an id nobody creates is simply never used.
 */
import type { ComposerOverrides, RoutingExplanation } from "@agent-plane/core";
import type { ComposerService, DraftPreview } from "./composer/service.js";
import type { Orchestrator } from "./orchestrator.js";
import type { TaskPlan } from "./operator-plan.js";
import { explainRoute, route, routeInputs, type RouteDeps } from "./router.js";
import { RunEstimates, type RunEstimateDeps, type TaskEstimate } from "./run-estimate.js";
import { draftReader, draftTask, type CreateTaskInput, type TaskRow } from "./tasks.js";

export interface MissionPreview {
  draftId: string;
  explanation: RoutingExplanation;
  /** Null when the composer is off for this workspace. */
  composition: DraftPreview | null;
  estimate: TaskEstimate;
  plan: TaskPlan;
}

export interface TaskPreviewDeps {
  route: Omit<RouteDeps, "tasks">;
  estimate: Omit<RunEstimateDeps, "tasks">;
  composer: ComposerService | undefined;
  unbindable: Orchestrator["newTaskUnbindable"];
  plan(row: TaskRow): TaskPlan;
}

export type MissionPreviewResult = { ok: true; preview: MissionPreview } | { ok: false; status: number; error: string; reason?: string };

/** `assistantId` asks what the mission would be on another agent, as `overrides.harness_model` of a compose does. */
export async function previewMission(deps: TaskPreviewDeps, input: CreateTaskInput, assistantId?: string): Promise<MissionPreviewResult> {
  const { row } = draftTask(input);
  const tasks = draftReader(row);
  const overrides: ComposerOverrides | undefined = assistantId === undefined ? undefined : { harness_model: { assistantId } };
  const composed = await deps.composer?.previewDraft(row, overrides, deps.unbindable(row.repo_path !== null));
  if (composed && !composed.ok) return composed;
  const routed = (): RoutingExplanation => {
    const routeDeps: RouteDeps = { ...deps.route, tasks };
    const options = assistantId === undefined ? {} : { override: assistantId as never };
    const inputs = routeInputs(routeDeps, row.id, "intake", options);
    return explainRoute(routeDeps, inputs, route(inputs.request, inputs.candidates), "intake", options);
  };
  return {
    ok: true,
    preview: {
      draftId: row.id,
      // The composition routed the mission itself, so its answer is shown rather than a second one.
      explanation: composed?.explanation ?? routed(),
      composition: composed?.preview ?? null,
      estimate: new RunEstimates({ ...deps.estimate, tasks }).forTask(row.id, assistantId === undefined ? {} : { assistantId })!,
      plan: deps.plan(row),
    },
  };
}
