/**
 * What a mission create may ask for, read once for both routes that take it: `POST /api/tasks` (and a
 * subtask create), which stores the mission, and `POST /api/tasks/preview`, which stores nothing. Sharing the
 * reading is what keeps a preview from accepting a mission that the create would refuse.
 */
import type { RoutingProfile, TaskIntent, WaitInput } from "@agent-plane/core";
import type { ResolvedConfig } from "../config.js";
import { ConversationError, type ConversationService } from "./conversations.js";
import { IDEMPOTENCY_KEY } from "./idempotency.js";
import { isMissionIdeaSource } from "./mission-ideas.js";

export interface CreateBody {
  goal?: string; constraints?: string[]; repoPath?: string; repo?: string; profile?: RoutingProfile; wait?: WaitInput;
  overrides?: TaskIntent["overrides"]; mode?: string; runAs?: string; idempotencyKey?: string; propose?: boolean;
  requiredAppId?: string; sourceIdea?: unknown; conversationId?: unknown; draftId?: unknown;
}

export class IntakeError extends Error {
  constructor(readonly status: number, readonly reason: string | undefined, message: string) { super(message); }
}

export interface IntakeContext {
  config: ResolvedConfig;
  conversations: Pick<ConversationService, "resolve">;
  repoAllowed(path: string): boolean;
  /** The credential holds no `commands.write`: only the fields below, and only an exposed repository. */
  narrow: boolean;
  /** The request came through the remote listener, which sees repository aliases and never host paths. */
  remote: boolean;
  /** Set on a subtask create. */
  parentTaskId?: string;
  /** A preview stores nothing, so it needs no idempotency key. */
  preview?: boolean;
}

const NARROW = ["goal", "constraints", "repo", "profile", "idempotencyKey", "propose"];
const NARROW_REMOTE = ["repoPath", "conversationId", "draftId"];
/** The shape `newTaskId` mints. A draft id becomes a branch and directory name, so nothing else is let through. */
const DRAFT_ID = /^AG-[0-9a-z]{8,16}$/;

const refuse = (status: number, reason: string, message: string) => new IntakeError(status, reason, message);

/** The resolved repository, agent lane, conversation root and draft id of a create. Throws `IntakeError`. */
export function readIntake(body: CreateBody, ctx: IntakeContext): { goal: string; repoPath?: string; runAs?: string; conversationRoot?: string; draftId?: string } {
  const { config, narrow, remote } = ctx;
  const { goal, idempotencyKey, propose, sourceIdea, conversationId, draftId } = body;
  let { repoPath, runAs } = body;
  // The remote workspace projection exposes aliases, never host paths. Resolve a Web-supplied
  // alias only on the remote listener; local callers keep the existing absolute-path contract.
  if (remote && body.repo === undefined && repoPath !== undefined) {
    const resolved = typeof repoPath === "string" && Object.hasOwn(config.mcp.repos, repoPath) ? config.mcp.repos[repoPath] : undefined;
    if (!resolved || !ctx.repoAllowed(resolved)) throw refuse(403, "repo_not_allowed", "repository alias is not exposed remotely");
    repoPath = resolved;
  }
  if (narrow) {
    const allowed = remote ? [...NARROW, ...NARROW_REMOTE] : NARROW;
    const extra = Object.keys(body).filter((k) => !allowed.includes(k));
    if (extra.length > 0) throw refuse(403, "narrow_credential", `this credential may not send ${extra.join(", ")}`);
    if (idempotencyKey === undefined && !ctx.preview) throw refuse(400, "invalid_input", "idempotencyKey is required for this credential");
    if (body.repo === undefined && !(remote && repoPath !== undefined)) throw refuse(400, "invalid_input", "repo (an mcp.repos alias) is required for this credential");
  }
  if (sourceIdea !== undefined && !isMissionIdeaSource(sourceIdea)) {
    throw refuse(400, "invalid_input", "sourceIdea must contain an ideaId and positive integer revision");
  }
  if (typeof goal !== "string" || !goal.trim()) throw new IntakeError(400, undefined, "goal is required");
  if (idempotencyKey !== undefined && (typeof idempotencyKey !== "string" || !IDEMPOTENCY_KEY.test(idempotencyKey))) {
    throw refuse(400, "invalid_input", "idempotencyKey must match ^[A-Za-z0-9._:-]{16,128}$");
  }
  if (draftId !== undefined && (typeof draftId !== "string" || !DRAFT_ID.test(draftId) || ctx.parentTaskId !== undefined)) {
    throw refuse(400, "invalid_input", "draftId must be the id a preview answered, and never names a subtask");
  }
  // conversation-v1 (2.42): a follow-up joins the thread of the mission it names. Never on a subtask create.
  if (conversationId !== undefined && ctx.parentTaskId !== undefined) throw refuse(400, "invalid_input", "a subtask cannot join a conversation");
  let conversationRoot: string | undefined;
  if (conversationId !== undefined) {
    try { conversationRoot = ctx.conversations.resolve(conversationId); }
    catch (err) { if (err instanceof ConversationError) throw refuse(err.status, err.reason, err.message); throw err; }
  }
  if (propose !== undefined && typeof propose !== "boolean") throw refuse(400, "invalid_input", "propose must be a boolean");
  if (body.repo !== undefined) {
    if (repoPath !== undefined) throw refuse(400, "invalid_input", "send repo or repoPath, not both");
    if (typeof body.repo !== "string" || !Object.hasOwn(config.mcp.repos, body.repo)) {
      throw refuse(403, "repo_not_allowed", "repo is not an exposed repository alias");
    }
    repoPath = config.mcp.repos[body.repo];
  }
  if (repoPath !== undefined && typeof repoPath !== "string") throw new IntakeError(400, undefined, "repoPath must be a string");
  if (repoPath && !ctx.repoAllowed(repoPath)) throw new IntakeError(403, undefined, `Repository ${repoPath} is not in this workspace's allowlist`);
  // Owner question Q1 (ADR): unset keeps today's behaviour; `mcp.runAs: agent` runs narrow creates as the agent user.
  if (narrow && config.mcp.runAs) runAs = config.mcp.runAs;
  return {
    goal: goal.trim(),
    ...(repoPath !== undefined ? { repoPath } : {}),
    ...(runAs !== undefined ? { runAs } : {}),
    ...(conversationRoot !== undefined ? { conversationRoot } : {}),
    ...(draftId !== undefined ? { draftId: draftId as string } : {}),
  };
}

/** The checks on what the mission itself carries. Throws a plain `Error`, which both routes answer with 400. */
export function assertMissionFields(body: CreateBody, resolved: { repoPath?: string; runAs?: string }, config: ResolvedConfig): void {
  const { constraints, profile, wait, overrides, mode } = body;
  if (body.requiredAppId !== undefined && (typeof body.requiredAppId !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(body.requiredAppId))) {
    throw new Error("Invalid required app ID");
  }
  if (wait && mode && mode !== "single") throw new Error("K1 waits require single mode");
  // K7 widens overrides by exactly one field: `model`, the requested
  // SELECTOR. It is recorded as intent and never resolved here.
  if (overrides && (typeof overrides !== "object" || Object.keys(overrides).some((k) => k !== "assistantId" && k !== "model") ||
      (overrides.assistantId !== undefined && typeof overrides.assistantId !== "string") ||
      (overrides.model !== undefined && (typeof overrides.model !== "string" || !overrides.model.trim())))) throw new Error("overrides accept only assistantId and model");
  if (constraints && (!Array.isArray(constraints) || constraints.some((c) => typeof c !== "string"))) throw new Error("constraints must be strings");
  if (profile && !["auto", "preserve-quota", "fastest", "best-quality", "lowest-tokens"].includes(profile)) throw new Error("Invalid routing profile");
  // P0-A2: an agent task is refused here, not at launch, when the host cannot keep its code
  // away from the plane user. It needs a repository: the agent cannot reach the workspace dir.
  if (resolved.runAs !== undefined) {
    if (resolved.runAs !== "agent") throw new Error('runAs accepts only "agent"');
    if (!config.execution.agentUser) throw new Error('runAs "agent" needs execution.agentUser, which this workspace does not configure');
    if (!resolved.repoPath) throw new Error('runAs "agent" needs a repository');
    if (mode && mode !== "single") throw new Error('runAs "agent" requires single mode');
  }
}
