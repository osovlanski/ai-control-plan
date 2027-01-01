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
 *
 * `team` (API 2.53) is the same work seen by duty: the parts' authors write, another vendor reviews, and the
 * author of the last part fixes. The Operator proposes whether a second vendor is worth its quota and who it could
 * be. What each duty may do is fixed where it runs, so nothing here can widen it, and the router still picks.
 */
import { createHash } from "node:crypto";
import { classifyTaskV2, REVIEW_LOOP_MAX_ROUNDS, type CapabilityManifest, type TaskIntent, type WaitInput } from "@agent-plane/core";
import { canonicalJson } from "../registry-contract.js";
import { PHASE_PROFILES, decomposePrompt } from "./operator-decomposition.js";
import type { operatorPreview } from "./operator-preview.js";
import type { StandingDefault } from "./operator-preview-models.js";
import { modelVendor, reviewFilterFailures } from "./review-rules.js";
import type { SubtaskService } from "./subtasks.js";

type Preview = ReturnType<typeof operatorPreview>;
type Phase = Preview["phases"][number];

export const APP_SPLIT_REASON = "This mission needs the selected app. Run it as one mission so the app stays attached.";
export type PlanBlock = "required_app" | "parent_is_subtask" | "parent_started" | "already_split" | "not_splittable";
export interface PlanParent { requiredAppId?: string; id: string; goal: string; state: string; parent_task_id: string | null; repo_path: string | null; run_as: string | null; constraints: string[] }

/** An assistant the plan could use. `eligible` is the router's standing verdict (`standingCandidates`). */
export interface PlanAssistant { id: string; provider: string; manifest: CapabilityManifest | null; eligible: boolean }

/** Why the reviews route would refuse this task whoever reviews it. */
export type ReviewBlock = "no_repository" | "agent_lane_unsupported";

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

/** Why a second vendor is proposed. All of it is read from the goal by rules; a model's tag has no say here. */
export type TeamReason = "review_requested" | "high_stakes" | "sensitive_area";

export interface PlanTeam {
  /** `solo`: the plane's checks are enough. `pair`: another vendor's model reviews and the author fixes. */
  tier: "solo" | "pair";
  because: TeamReason[];
  /** Who could review, by the same forecast as `review`. */
  review: Pick<PlanReview, "status" | "reviewers">;
  loop: {
    maxRounds: number;
    /** Why a review loop would be refused on this work whoever reviews it; null when one may be asked for. */
    blockedBy: ReviewBlock | "no_plane_checks" | null;
    /** The task, this one or a part, whose loop runs or has passed. */
    taskId: string | null;
  };
}

export interface TaskPlan {
  taskId: string;
  planDigest: string;
  /** Why this plan cannot be applied now; null when it can. */
  blockedBy: PlanBlock | null;
  /** Subtasks the task already has. */
  subtaskIds: string[];
  /** Exactly the subtasks an approval creates. */
  parts: Array<Phase & {
    profile: string;
    /** API 2.58: what a part without a proposal would run on, as things stand; null when that is not known. Not part of the approval. */
    expected: StandingDefault | null;
  }>;
  /** The independent review of the parts' work, when the goal asks for one. An approval does not create it. */
  review: PlanReview | null;
  /** Null for a task that is a part itself or has started: its team is no longer a proposal. */
  team: PlanTeam | null;
  decomposition: Preview["decomposition"];
  evidenceAsOf: string | null;
}

export interface CreatedPart { phase: Phase["id"]; taskId: string; dependsOn: string[]; profile: string; modelStatus: Phase["modelStatus"]; assistantId: string | null; model: string | null }

export interface ReviewContext {
  assistants: PlanAssistant[];
  /** The plane checks finished work. Without that no review can pass, so no loop may start. */
  checksRun: boolean;
  /** The first of these tasks whose review loop runs or has passed. A stopped one may be asked for again. */
  loopOn(taskIds: string[]): string | null;
  /** What this work would run on unpinned (`standingDefault`). */
  defaultFor?(intent: Pick<TaskIntent, "goal" | "constraints" | "profile" | "planPart">): StandingDefault | null;
}

function forecastReview(parent: PlanParent, writers: ReadonlyArray<Pick<Phase, "proposal">>, ctx: ReviewContext): Pick<PlanReview, "status" | "reviewers"> {
  const none = (status: PlanReview["status"]) => ({ status, reviewers: [] });
  if (!parent.repo_path) return none("no_repository");
  if (parent.run_as === "agent") return none("agent_lane_unsupported");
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

/** Areas where our own reviews found what the checks missed: stored data, access, contracts, scheduling, CI, agent rules. */
const SENSITIVE = /\b(?:migrations?|schemas?|permissions?|auth(?:entication|orization)?|credentials?|secrets?|api contracts?|scheduler|ci (?:workflows?|pipelines?)|agents\.md|claude\.md)\b|מיגרצי|הרשא|אימות|סודות|סכמ[הת]|חוזה|תזמון/i;
/** The classifier calls any goal that mentions a review a review, also one that opens by asking for a change. */
const OPENS_WITH_EDIT = /^\s*(?:please\s+)?(?:add|build|change|create|fix|implement|migrate|move|refactor|remove|rename|replace|rewrite|update)\s/i;
/** The classifier reads only Latin script, so a Hebrew goal needs its own evidence that it asks for a change. */
const HEBREW_EDIT = /(?:^|[ ,.])ו?(?:תקן|ממש|בנה|הוסף|שנה|שפר|עדכן|מחק|החלף|העבר|כתוב|צור)(?= )/;

/** Only work that changes something is worth a second vendor. Unsure means solo: a person can still ask for a review. */
function teamReasons(goal: string, parts: ReadonlyArray<Pick<Phase, "readOnly">>, reviewRequested: boolean): TeamReason[] {
  const read = classifyTaskV2({ goal });
  const edits = parts.length ? parts.some((p) => !p.readOnly) : !read.readOnly && (read.unread === "not-latin" ? HEBREW_EDIT.test(goal) : read.kind === "coding" || OPENS_WITH_EDIT.test(goal));
  if (!edits) return [];
  return [...(reviewRequested ? ["review_requested" as const] : []), ...(read.highStakes ? ["high_stakes" as const] : []), ...(SENSITIVE.test(goal) ? ["sensitive_area" as const] : [])];
}

function teamFor(parent: PlanParent, parts: Phase[], reviewRequested: boolean, subtaskIds: string[], ctx: ReviewContext): PlanTeam {
  // One task keeps its ordinary route, so nobody is named as its author before it starts.
  const review = forecastReview(parent, parts.length ? parts : [{ proposal: null }], ctx);
  const because = teamReasons(parent.goal, parts, reviewRequested);
  const refused = review.status === "expected" || review.status === "undecided" || review.status === "no-eligible-reviewer" ? null : review.status;
  return { tier: because.length ? "pair" : "solo", because, review,
    loop: { maxRounds: REVIEW_LOOP_MAX_ROUNDS, blockedBy: refused ?? (ctx.checksRun ? null : "no_plane_checks"), taskId: ctx.loopOn([parent.id, ...subtaskIds]) } };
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
  // Everything the person is approving, and nothing that moves without changing it (the evidence date, the reviewer forecast, the default model).
  const planDigest = `sha256:${createHash("sha256").update(canonicalJson({ taskId: parent.id, goal: parent.goal, parts, review: review && { goal: review.goal, after: review.after } })).digest("hex")}`;
  const blockedBy: PlanBlock | null = parent.parent_task_id !== null ? "parent_is_subtask"
    // A parent that ran, or is running, has done some of this work itself.
    : parent.state !== "CREATED" ? "parent_started"
    : subtaskIds.length > 0 ? "already_split"
    : parent.requiredAppId ? "required_app"
    : phases.length < 2 ? "not_splittable" : null;
  const team = blockedBy === "required_app" || blockedBy === "parent_is_subtask" || blockedBy === "parent_started" ? null : teamFor(parent, parts, asked !== undefined, subtaskIds, ctx);
  // The agent lane has its own assistants, so nothing is forecast for it.
  const expected = (p: (typeof parts)[number], i: number) => p.proposal || parent.run_as === "agent" ? null
    : ctx.defaultFor?.({ goal: p.goal, constraints: partConstraints(parent, parts, i), profile: p.profile, planPart: true }) ?? null;
  return { taskId: parent.id, planDigest, blockedBy, subtaskIds, parts: parts.map((p, i) => ({ ...p, expected: expected(p, i) })), review, team, decomposition: preview.decomposition, evidenceAsOf: preview.evidenceAsOf };
}

export interface PlanWriter {
  subtasks: SubtaskService;
  create(input: { goal: string; constraints: string[]; repoPath?: string; profile: TaskIntent["profile"]; overrides?: TaskIntent["overrides"]; runAs?: "agent"; parentTaskId: string; expectsChanges?: true; planPart: true }): string;
  attach(taskId: string, wait: WaitInput): void;
}

/** What a part is told besides its goal. The forecast reads the same lines, so it cannot differ from the start. */
function partConstraints(parent: PlanParent, parts: ReadonlyArray<Pick<Phase, "dependsOn" | "readOnly" | "check">>, i: number): string[] {
  const part = parts[i]!;
  return [
    ...parent.constraints,
    `This is part ${i + 1} of ${parts.length} of a larger request: "${parent.goal}". Do only this part.${parent.repo_path && part.dependsOn.length ? " The earlier parts are already in this working tree." : ""}`,
    ...(part.readOnly ? ["Do not edit any files."] : []),
    `Done when: ${part.check}.`,
  ];
}

/** Creates every part. Call inside one transaction: all of the plan exists afterwards, or none of it. */
export function createParts(parent: PlanParent, plan: TaskPlan, writer: PlanWriter): CreatedPart[] {
  if (parent.requiredAppId) throw new Error(APP_SPLIT_REASON);
  const ids = new Map<string, string>();
  return plan.parts.map((part, i) => {
    const dependsOn = part.dependsOn.map((d) => ids.get(d)!);
    const wait: WaitInput | undefined = dependsOn.length ? { kind: "dependency", dependsOn, reason: `Waiting for the ${part.dependsOn.join(" and ")} part` } : undefined;
    writer.subtasks.assertCanAdopt(parent.id, { ...(wait ? { wait } : {}) });
    const taskId = writer.create({
      goal: part.goal,
      constraints: partConstraints(parent, plan.parts, i),
      ...(parent.repo_path ? { repoPath: parent.repo_path } : {}),
      profile: part.profile as TaskIntent["profile"],
      ...(part.proposal ? { overrides: { assistantId: part.proposal.assistantId, model: part.proposal.model } as TaskIntent["overrides"] } : {}),
      ...(parent.run_as === "agent" ? { runAs: "agent" as const } : {}),
      parentTaskId: parent.id,
      planPart: true,
      // A docs part may answer in text, so only these two are held to having changed a file.
      ...(part.id === "code" || part.id === "tests" ? { expectsChanges: true as const } : {}),
    });
    ids.set(part.id, taskId);
    if (wait) writer.attach(taskId, wait);
    return { phase: part.id, taskId, dependsOn, profile: part.profile, modelStatus: part.modelStatus,
      assistantId: part.proposal?.assistantId ?? null, model: part.proposal?.model ?? null };
  });
}
