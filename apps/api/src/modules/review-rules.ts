/**
 * What routing and launching must know about a review task (migration 073). Kept apart from
 * `reviews.ts` so the router and the orchestrator read one small module, and there is one selector:
 * the router picks the reviewer, these are only two more hard filters it applies.
 */
import type { CapabilityManifest, TaskIntent, TaskKind } from "@agent-plane/core";
import type { ApprovalMode } from "../config.js";
import { stricterApproval } from "./harness/control-plane-bridge.js";
import type { Db } from "../db/index.js";

export type ModelVendor = "anthropic" | "openai";
export interface ReviewImplementer { assistantId: string; vendor: ModelVendor | null }

/**
 * Whose model did the work. Two assistants on one vendor's models are not independent, and a runtime
 * that can serve any vendor's (Bedrock, OpenRouter, Cursor) says nothing by itself, so it is read
 * from the model the provider reported, or stays unknown. Unknown never counts as independent.
 */
export function modelVendor(provider: string, manifest: CapabilityManifest | null | undefined, model?: string | null): ModelVendor | null {
  if (provider === "anthropic" || provider === "openai") return provider;
  // Test-only, as in model-selection.ts: a fake stands in for the harness it declares.
  if (provider === "fake") {
    const harness = manifest?.providerDetail?.harness;
    return harness === "claude-code" ? "anthropic" : harness === "codex" ? "openai" : null;
  }
  if (!model) return null;
  if (/(^|[^a-z])(claude|anthropic)/i.test(model)) return "anthropic";
  return /(^|[^a-z])(gpt|openai|codex)/i.test(model) ? "openai" : null;
}

export interface ReviewRules { requireIndependent: boolean; implementers: ReviewImplementer[]; reviewedSha: string; prompt: string }

/** Undefined for a task that is not a review. */
export function reviewRules(db: Db, taskId: string): ReviewRules | undefined {
  const row = db.prepare("SELECT require_independent, implementers_json, reviewed_sha, prompt FROM task_reviews WHERE review_task_id = ?").get(taskId) as
    { require_independent: number; implementers_json: string; reviewed_sha: string; prompt: string } | undefined;
  return row && { requireIndependent: row.require_independent === 1, implementers: JSON.parse(row.implementers_json) as ReviewImplementer[], reviewedSha: row.reviewed_sha, prompt: row.prompt };
}

/** API 2.49: the commit a fix round starts from: the one its review read. API 2.85: or the pushed one whose checks failed. Undefined for every other task. */
export function fixBaseCommit(db: Db, taskId: string): string | undefined {
  return (db.prepare("SELECT r.reviewed_sha AS sha FROM task_review_fixes f JOIN task_reviews r ON r.id = f.review_id WHERE f.fix_task_id = ?").get(taskId) as { sha: string } | undefined)?.sha
    ?? checkFix(db, taskId)?.base_sha;
}
/** API 2.85: a try to fix a followed mission's failed checks, with what was left of that mission's caps. Undefined for every other task. */
export function checkFix(db: Db, taskId: string): { task_id: string; base_sha: string; max_tokens: number | null; max_cost_usd: number | null } | undefined {
  return db.prepare("SELECT task_id, base_sha, max_tokens, max_cost_usd FROM mission_follow_fixes WHERE fix_task_id = ?").get(taskId) as ReturnType<typeof checkFix>;
}

/** Fixes can themselves be reviewed. Diagnostics belong in the prompt, never in app or risk matching.
 * Carry the strictest permission actually requested along the chain, including start-only overrides. */
export function repairSource(db: Db, taskId: string) {
  const parent = db.prepare(`SELECT id, goal, task_kind FROM tasks WHERE id IN (
    SELECT task_id FROM mission_follow_fixes WHERE fix_task_id = ?
    UNION ALL SELECT r.target_task_id FROM task_review_fixes f JOIN task_reviews r ON r.id = f.review_id WHERE f.fix_task_id = ?)`);
  let source: { id: string; goal: string; task_kind: TaskKind | null } | undefined;
  let permission: ApprovalMode = "auto-approve";
  for (;;) {
    const row = parent.get(taskId, taskId) as typeof source;
    if (!row) return source && { ...source, permission };
    taskId = row.id;
    source = row;
    const modes = db.prepare("SELECT json_extract(policy, '$.approval.mode') FROM execution_requests WHERE task_id = ? AND superseded = 0")
      .pluck().all(taskId) as ApprovalMode[];
    for (const mode of modes) permission = stricterApproval(permission, mode);
  }
}

/** The work a review reads, as it was first asked for: a fix round's goal lists findings, so its size comes from the task it fixes. */
export function reviewedIntent(db: Db, reviewTaskId: string): TaskIntent | undefined {
  const reviewed = db.prepare("SELECT target_task_id AS id FROM task_reviews WHERE review_task_id = ?");
  const fixed = db.prepare("SELECT r.target_task_id AS id FROM task_review_fixes f JOIN task_reviews r ON r.id = f.review_id WHERE f.fix_task_id = ?");
  let work = reviewed.get(reviewTaskId) as { id: string } | undefined;
  for (let next = work; next; next = fixed.get(next.id) as { id: string } | undefined) work = next;
  const row = work && db.prepare("SELECT intent_json FROM tasks WHERE id = ?").get(work.id) as { intent_json: string } | undefined;
  return row && JSON.parse(row.intent_json) as TaskIntent;
}

export const NOT_ISOLATED = "cannot run a review without connectors, plugins and hooks";
export const NOT_INDEPENDENT = "not independent of the reviewed work";

/** The router's hard filters for one candidate of a review. They hold on every later route too: failover, wake and hand-off. */
export function reviewFilterFailures(rules: ReviewRules, provider: string, manifest: CapabilityManifest | null): string[] {
  const failures: string[] = [];
  if (manifest?.harness?.reviewIsolation !== true) failures.push(NOT_ISOLATED);
  if (rules.requireIndependent) {
    const own = modelVendor(provider, manifest);
    if (own === null) failures.push(`${NOT_INDEPENDENT}: its model vendor is unknown`);
    else if (rules.implementers.length === 0 || rules.implementers.some((i) => i.vendor === null)) failures.push(`${NOT_INDEPENDENT}: an implementer's model vendor is unknown`);
    else if (rules.implementers.some((i) => i.vendor === own)) failures.push(`${NOT_INDEPENDENT}: ${own} models did the work`);
  }
  return failures;
}
