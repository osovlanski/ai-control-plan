/**
 * Turns the Operator's plan for a task into subtasks (API 2.47). The person reads the plan
 * (`GET /api/tasks/:id/plan`) and approves exactly that plan by its digest (`POST`, same path). The
 * plane computes the plan again from the task's own goal, so a caller can approve or refuse it but
 * never supply one, and a plan that moved since it was read creates nothing.
 *
 * A part whose model is `ranked` is pinned to the proposal the person approved. This is that
 * person's explicit override of one task, not K13 choosing by itself: K13 stays in shadow. Any other
 * part is created without a model and is routed the ordinary way when it starts.
 *
 * A review of the parts' own work is not a part. A subtask could be pinned to the model that wrote the
 * code, and whoever wrote it can't be its independent reviewer. The plan lists it as `review`: it comes
 * last, and it is asked for through the reviews route (2.48) once the work is done. This module only
 * forecasts who could do it, with that route's own rule; nothing here creates or starts a review.
 */
import { createHash } from "node:crypto";
import type { CapabilityManifest, TaskIntent, WaitInput } from "@agent-plane/core";
import { canonicalJson } from "../registry-contract.js";
import { PHASE_PROFILES, decomposePrompt } from "./operator-decomposition.js";
import type { operatorPreview } from "./operator-preview.js";
import { modelVendor, reviewFilterFailures } from "./review-rules.js";
import type { SubtaskService } from "./subtasks.js";

type Preview = ReturnType<typeof operatorPreview>;
type Phase = Preview["phases"][number];

export type PlanBlock = "parent_is_subtask" | "parent_started" | "already_split" | "not_splittable";
export interface PlanParent { id: string; goal: string; state: string; parent_task_id: string | null; repo_path: string | null; run_as: string | null; constraints: string[] }

/** An assistant the plan could use. `eligible` is the router's standing verdict (`standingCandidates`). */
export interface PlanAssistant { id: string; provider: string; manifest: CapabilityManifest | null; eligible: boolean }

/** Why the reviews route would refuse this task whoever reviews it. */
export type ReviewBlock = "no_repository" | "agent_lane_unsupported" | "composer_revision_required";

export interface PlanReview {
  goal: string;
  /** The parts whose work it reads. All of them come first. */
  after: Phase["id"][];
  /**
   * `expected`: `reviewers` can do it, if the parts run on their proposed models. `undecided`: a part has no
   * proposed model yet, so nobody can say whose work it will be. A forecast: the router decides from who ran.
   */
  status: "expected" | "undecided" | "no-eligible-reviewer" | ReviewBlock;
  reviewers: string[];
}

export interface TaskPlan {
  taskId: string;
  planDigest: string;
  /** Why this plan cannot be applied now; null when it can. */
  blockedBy: PlanBlock | null;
  /** Subtasks the task already has. */
  subtaskIds: string[];
  /** Exactly the subtasks an approval creates. */
  parts: Array<Phase & { profile: string }>;
  /** The independent review of the parts' work, when the goal asks for one. An approval does not create it. */
  review: PlanReview | null;
  decomposition: Preview["decomposition"];
  evidenceAsOf: string | null;
}

export interface CreatedPart { phase: Phase["id"]; taskId: string; dependsOn: string[]; profile: string; modelStatus: Phase["modelStatus"]; assistantId: string | null; model: string | null }

export interface ReviewContext { assistants: PlanAssistant[]; revisionRequired: boolean }

function forecastReview(parent: PlanParent, writers: Phase[], ctx: ReviewContext): Pick<PlanReview, "status" | "reviewers"> {
  const none = (status: PlanReview["status"]) => ({ status, reviewers: [] });
  if (!parent.repo_path) return none("no_repository");
  if (parent.run_as === "agent") return none("agent_lane_unsupported");
  if (ctx.revisionRequired) return none("composer_revision_required");
  const undecided = writers.some((p) => !p.proposal);
  const implementers = writers.flatMap((p) => {
    const author = p.proposal && ctx.assistants.find((a) => a.id === p.proposal!.assistantId);
    return p.proposal ? [{ assistantId: p.proposal.assistantId, vendor: author ? modelVendor(author.provider, author.manifest, p.proposal.model) : null }] : [];
  });
  // The authors already named rule out their vendors. With none named, someone must at least be able to review.
  const rules = { requireIndependent: implementers.length > 0, implementers, reviewedSha: "", prompt: "" };
  const able = ctx.assistants.filter((a) => a.eligible && reviewFilterFailures(rules, a.provider, a.manifest).length === 0);
  if (able.length === 0) return none("no-eligible-reviewer");
  return undecided ? none("undecided") : { status: "expected", reviewers: able.map((a) => a.id) };
}

export function planFor(parent: PlanParent, preview: Preview, subtaskIds: string[], ctx: ReviewContext): TaskPlan {
  // The preview cuts a part's goal for display. A part that will run needs all of it.
  const full = preview.phases.length ? decomposePrompt(parent.goal).steps : [];
  const phases = preview.phases.map((p, i) => ({ ...p, goal: full[i]!.goal, profile: PHASE_PROFILES[p.id] }));
  // A review with no work before it reads something that already exists, so it has no author here: an ordinary part.
  const at = phases.findIndex((p) => p.id === "review");
  const asked = at > 0 ? phases[at]! : undefined;
  // The review reads all of the work, so a part that waited for it waits for what the review waited for.
  const parts = phases.filter((p) => p !== asked).map((p) => (asked && p.dependsOn.includes("review") ? { ...p, dependsOn: asked.dependsOn } : p));
  const review = asked ? { goal: asked.goal, after: parts.map((p) => p.id), ...forecastReview(parent, parts, ctx) } : null;
  // Everything the person is approving, and nothing that moves without changing it (the evidence date, the reviewer forecast).
  const planDigest = `sha256:${createHash("sha256").update(canonicalJson({ taskId: parent.id, goal: parent.goal, parts, review: review && { goal: review.goal, after: review.after } })).digest("hex")}`;
  const blockedBy: PlanBlock | null = parent.parent_task_id !== null ? "parent_is_subtask"
    // A parent that ran, or is running, has done some of this work itself.
    : parent.state !== "CREATED" ? "parent_started"
    : subtaskIds.length > 0 ? "already_split"
    : phases.length < 2 ? "not_splittable" : null;
  return { taskId: parent.id, planDigest, blockedBy, subtaskIds, parts, review, decomposition: preview.decomposition, evidenceAsOf: preview.evidenceAsOf };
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
