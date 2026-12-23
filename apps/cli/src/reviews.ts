/**
 * `aos task reviews`: the CLI side of `GET /api/tasks/:id/reviews` (API 2.48). Read-only. The plane
 * computes the verdict; this file prints it with its reasons and never derives one.
 */
import type { TaskReview, TaskReviews } from "@agent-plane/core";
import { PlaneError } from "./client.js";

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
  ];
}

/** Text for `aos task reviews <id>`. Pure. */
export function reviewsText(b: TaskReviews): string {
  return [
    ...(b.reviewOf ? [`Task ${b.taskId} is a review of ${b.reviewOf}. Its verdict: aos task reviews ${b.reviewOf}`] : []),
    b.reviews.length ? `Reviews of ${b.taskId} (${b.reviews.length}), newest first:` : `No review of ${b.taskId}.`,
    ...b.reviews.flatMap(reviewLines),
  ].join("\n");
}
