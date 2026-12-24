/**
 * `aos task reviews`, `review`, `fix` and `review-loop`: the CLI side of `/api/tasks/:id/reviews` (API 2.48),
 * its fix route (API 2.49) and the loop of both (API 2.52). The plane computes the verdict; this file prints it and never derives one.
 */
import { REVIEW_LOOP_STOP_TEXT, type ReviewLoop, type TaskReview, type TaskReviews } from "@agent-plane/core";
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

/** A POST whose lost answer is told apart from a refusal. */
async function send<T>(client: PlaneClient, url: string, body: object, unknown: string, inspect: string): Promise<T> {
  try {
    return await client.request<T>("POST", url, { body, redirect: "error" });
  } catch (e) {
    const status = e instanceof PlaneError ? e.status : undefined;
    const detail = e instanceof Error ? e.message : String(e);
    if (status === undefined || status === 408 || status >= 500 || (status >= 200 && status < 300)) throw new PlaneError(`${unknown}: ${detail}. ${inspect}`, status);
    throw e;
  }
}

/** One line for a loop: what it is doing or why it ended, and where the work is. Pure. */
export function loopText(l: ReviewLoop): string {
  const n = `${l.rounds} of ${l.maxRounds} reviews started`;
  const what = l.state === "running" ? `running · ${n}${l.detail ? ` · waiting: ${l.detail}` : ""}`
    : l.state === "passed" ? `PASSED · ${n}`
    : `STOPPED: ${l.reason ? REVIEW_LOOP_STOP_TEXT[l.reason] ?? l.reason : "no reason recorded"} · ${n}${l.detail ? ` · ${l.detail}` : ""}`;
  const { used, limit } = l.tokens;
  return `Review loop ${what}\n  tokens: ${used ?? "not reported"} of ${limit ?? "no limit yet"} · the work is in task ${l.tipTaskId}`;
}

/** Asks for a loop over `taskId`, or stops the one that runs. */
export async function reviewLoop(taskId: string, stop: boolean, client: PlaneClient): Promise<{ loop: ReviewLoop; text: string }> {
  const inspect = `Check aos task reviews ${taskId} before retrying.`;
  const loop = await send<ReviewLoop>(client, `/api/tasks/${encodeURIComponent(taskId)}/review-loop${stop ? "/stop" : ""}`, {}, `The review loop may or may not have ${stop ? "stopped" : "started"}`, inspect);
  if (typeof loop?.id !== "string" || typeof loop.tokens !== "object" || typeof loop.tipTaskId !== "string") throw new PlaneError(`The plane did not describe the review loop. ${inspect}`);
  return { loop, text: `${loopText(loop)}\nProgress: aos task reviews ${taskId}` };
}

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
  const receipt = await send<RoundReceipt>(connect("commands.write"), url, assistant === undefined ? {} : { assistantId: assistant }, `The ${kind} may or may not have started`, inspect);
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
    ...(b.loop ? [loopText(b.loop)] : []),
    b.reviews.length ? `Reviews of ${b.taskId} (${b.reviews.length}), newest first:` : `No review of ${b.taskId}.`,
    ...b.reviews.flatMap(reviewLines),
  ].join("\n");
}
