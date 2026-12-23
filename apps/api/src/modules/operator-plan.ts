/**
 * Turns the Operator's plan for a task into subtasks (API 2.47). The person reads the plan
 * (`GET /api/tasks/:id/plan`) and approves exactly that plan by its digest (`POST`, same path). The
 * plane computes the plan again from the task's own goal, so a caller can approve or refuse it but
 * never supply one, and a plan that moved since it was read creates nothing.
 *
 * A part whose model is `ranked` is pinned to the proposal the person approved. This is that
 * person's explicit override of one task, not K13 choosing by itself: K13 stays in shadow. Any other
 * part is created without a model and is routed the ordinary way when it starts.
 */
import { createHash } from "node:crypto";
import type { TaskIntent, WaitInput } from "@agent-plane/core";
import { canonicalJson } from "../registry-contract.js";
import { PHASE_PROFILES, decomposePrompt } from "./operator-decomposition.js";
import type { operatorPreview } from "./operator-preview.js";
import type { SubtaskService } from "./subtasks.js";

type Preview = ReturnType<typeof operatorPreview>;
type Phase = Preview["phases"][number];

export type PlanBlock = "parent_is_subtask" | "parent_started" | "already_split" | "not_splittable";
export interface PlanParent { id: string; goal: string; state: string; parent_task_id: string | null; repo_path: string | null; run_as: string | null; constraints: string[] }

export interface TaskPlan {
  taskId: string;
  planDigest: string;
  /** Why this plan cannot be applied now; null when it can. */
  blockedBy: PlanBlock | null;
  /** Subtasks the task already has. */
  subtaskIds: string[];
  parts: Array<Phase & { profile: string }>;
  decomposition: Preview["decomposition"];
  evidenceAsOf: string | null;
}

export interface CreatedPart { phase: Phase["id"]; taskId: string; dependsOn: string[]; profile: string; modelStatus: Phase["modelStatus"]; assistantId: string | null; model: string | null }

export function planFor(parent: PlanParent, preview: Preview, subtaskIds: string[]): TaskPlan {
  // The preview cuts a part's goal for display. A part that will run needs all of it.
  const full = preview.phases.length ? decomposePrompt(parent.goal).steps : [];
  const parts = preview.phases.map((p, i) => ({ ...p, goal: full[i]!.goal, profile: PHASE_PROFILES[p.id] }));
  // Everything the person is approving, and nothing that moves without changing it (the evidence date).
  const planDigest = `sha256:${createHash("sha256").update(canonicalJson({ taskId: parent.id, goal: parent.goal, parts })).digest("hex")}`;
  const blockedBy: PlanBlock | null = parent.parent_task_id !== null ? "parent_is_subtask"
    // A parent that ran, or is running, has done some of this work itself.
    : parent.state !== "CREATED" ? "parent_started"
    : subtaskIds.length > 0 ? "already_split"
    : parts.length < 2 ? "not_splittable" : null;
  return { taskId: parent.id, planDigest, blockedBy, subtaskIds, parts, decomposition: preview.decomposition, evidenceAsOf: preview.evidenceAsOf };
}

export interface PlanWriter {
  subtasks: SubtaskService;
  create(input: { goal: string; constraints: string[]; repoPath?: string; profile: TaskIntent["profile"]; overrides?: TaskIntent["overrides"]; runAs?: "agent"; parentTaskId: string }): string;
  attach(taskId: string, wait: WaitInput): void;
}

/** Creates every part. Call inside one transaction: all of the plan exists afterwards, or none of it. */
export function createParts(parent: PlanParent, plan: TaskPlan, writer: PlanWriter): CreatedPart[] {
  const ids = new Map<string, string>();
  return plan.parts.map((part, i) => {
    const dependsOn = part.dependsOn.map((d) => ids.get(d)!);
    const wait: WaitInput | undefined = dependsOn.length ? { kind: "dependency", dependsOn, reason: `Waiting for the ${part.dependsOn.join(" and ")} part` } : undefined;
    writer.subtasks.assertCanAdopt(parent.id, { ...(wait ? { wait } : {}) });
    const taskId = writer.create({
      goal: part.goal,
      constraints: [
        ...parent.constraints,
        `This is part ${i + 1} of ${plan.parts.length} of a larger request: "${parent.goal}". Do only this part.${parent.repo_path && dependsOn.length ? " The earlier parts are already in this working tree." : ""}`,
        ...(part.readOnly ? ["Do not edit any files."] : []),
        `Done when: ${part.check}.`,
      ],
      ...(parent.repo_path ? { repoPath: parent.repo_path } : {}),
      profile: part.profile as TaskIntent["profile"],
      ...(part.proposal ? { overrides: { assistantId: part.proposal.assistantId, model: part.proposal.model } as TaskIntent["overrides"] } : {}),
      ...(parent.run_as === "agent" ? { runAs: "agent" as const } : {}),
      parentTaskId: parent.id,
    });
    ids.set(part.id, taskId);
    if (wait) writer.attach(taskId, wait);
    return { phase: part.id, taskId, dependsOn, profile: part.profile, modelStatus: part.modelStatus,
      assistantId: part.proposal?.assistantId ?? null, model: part.proposal?.model ?? null };
  });
}
