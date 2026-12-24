/**
 * `aos task reviews`, `review` and `fix`: the CLI side of `/api/tasks/:id/reviews` (API 2.48) and its
 * fix route (API 2.49). The plane computes the verdict; this file prints it and never derives one.
 */
import type { TaskReview, TaskReviews } from "@agent-plane/core";
import { PlaneError, type PlaneClient } from "./client.js";

const VERDICTS = new Set(["pending", "pass", "changes_requested", "incomplete", "invalid"]);

/** A shape check, not a contract validator: a plane older than API 2.48, or another body, is refused. */
export function checkReviews(body: unknown, taskId: string): TaskReviews {
  const fail = (why: string): never => { throw new PlaneError(`The plane's reviews for ${taskId} are not the API 2.48 shape, so nothing is shown: ${why}`); };
  if (typeof body !== "object" || body === null || Array.isArray(body)) return fail("not an object");
  const b = body as Partial<TaskReviews>;
  if (b.taskId !== taskId) fail(`taskId is ${JSON.stringify(b.taskId)}`);
  if (!Array.isArray(b.reviews)) return fail("reviews is not a list");
  for (const r of b.reviews) if (!r?.verdict || !VERDICTS.has(r.verdict.status)) fail(`review ${JSON.stringify(r?.id)} has no known verdict`);
  return body as TaskReviews;
}

interface RoundReceipt { reviewTaskId?: unknown; fixTaskId?: unknown; assistantId?: unknown; deferred?: unknown }

/** Starts a review of `taskId`, or a fix of what its newest review found. A refusal says why and what could run. */
export async function startRound(kind: "review" | "fix", taskId: string, assistant: string | undefined,
  connect: (capability: "tasks.read" | "commands.write") => PlaneClient): Promise<{ receipt: RoundReceipt; text: string }> {
  const path = `/api/tasks/${encodeURIComponent(taskId)}/reviews`;
  let url = path;
  if (kind === "fix") {
    const newest = checkReviews(await connect("tasks.read").request<unknown>("GET", path), taskId).reviews[0];
    if (!newest) throw new PlaneError(`Task ${taskId} has no review. Start one: aos task review ${taskId}`);
    url = `${path}/${encodeURIComponent(newest.id)}/fix`;
  }
  const inspect = `Check aos task reviews ${taskId} before retrying.`;
  let receipt: RoundReceipt;
  try {
    receipt = await connect("commands.write").request<RoundReceipt>("POST", url, { body: assistant === undefined ? {} : { assistantId: assistant }, redirect: "error" });
  } catch (e) {
    const status = e instanceof PlaneError ? e.status : undefined;
    const detail = e instanceof Error ? e.message : String(e);
    if (status === undefined || status === 408 || status >= 500 || (status >= 200 && status < 300)) throw new PlaneError(`The ${kind} may or may not have started: ${detail}. ${inspect}`, status);
    throw e;
  }
  const started = kind === "review" ? receipt?.reviewTaskId : receipt?.fixTaskId;
  if (typeof started !== "string" || !started) throw new PlaneError(`The plane did not name the ${kind} task. ${inspect}`);
  const next = kind === "review" ? `Result: aos task reviews ${taskId}` : `When it ends: aos task review ${started}`;
  return { receipt, text: `${kind === "review" ? "Review" : "Fix"} task ${started} · ${typeof receipt.assistantId === "string" ? receipt.assistantId : "assistant not reported"}${receipt.deferred ? " · waiting for an account" : ""}\n${next}` };
}

function reviewLines(r: TaskReview): string[] {
  const answers = new Map(r.report?.criteria.map((c) => [c.id, c]));
  return [
    `Round ${r.round} · ${r.verdict.status.toUpperCase()} · commit ${r.reviewedSha.slice(0, 12)} (${r.freshness}) · review task ${r.reviewTaskId}`,
    ...r.verdict.reasons.map((why) => `  because: ${why}`),
    `  work by ${r.implementers.join(", ") || "-"} · reviewed by ${r.observed.assistantIds.join(", ") || `${r.requested.assistantId} (asked; has not run)`} · model ${r.observed.model ?? "not reported"} · ${r.independent ? "independent" : "NOT shown to be independent"}`,
    `  plane checks at this commit: ${r.checks}`,
    ...r.criteria.map((c) => `  ${c.id} ${r.report ? answers.get(c.id)?.status ?? "not_checked" : "no answer"}: ${c.text}`),
    ...(r.report ? [
      ...r.report.findings.flatMap((f) => [`  ${f.severity} ${f.id}${f.file ? ` ${f.file}${f.line ? `:${f.line}` : ""}` : ""} (${f.evidence}): ${f.claim}`, `    ${f.failureScenario}`]),
      ...(r.report.findings.length ? [] : ["  no findings"]),
      ...r.report.limitations.map((l) => `  not checked: ${l}`),
      ...(r.report.score === null ? [] : [`  score ${r.report.score}/10 (trend only)`]),
    ] : []),
    ...(r.fix ? [`  fix: task ${r.fix.taskId} (${r.fix.state}); its reviews: aos task reviews ${r.fix.taskId}`] : r.canFix ? [`  to fix this: aos task fix ${r.targetTaskId}`] : []),
  ];
}

/** Text for `aos task reviews <id>`. Pure. */
export function reviewsText(b: TaskReviews): string {
  return [
    ...(b.reviewOf ? [`Task ${b.taskId} is a review of ${b.reviewOf}. Its verdict: aos task reviews ${b.reviewOf}`] : []),
    ...(b.fixOf ? [`Task ${b.taskId} fixes what round ${b.fixOf.round} found in ${b.fixOf.taskId}.`] : []),
    b.reviews.length ? `Reviews of ${b.taskId} (${b.reviews.length}), newest first:` : `No review of ${b.taskId}.`,
    ...b.reviews.flatMap(reviewLines),
  ].join("\n");
}
