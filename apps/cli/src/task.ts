/**
 * `aos task`: task reads, routing previews and starts over the plane's own routes. `provenance` (tlm-03) is the CLI side of
 * tlm-02a's `GET /api/tasks/:id/provenance` (API 2.12); `ls`, `show`, `events` and `verdict` are
 * p1-3 slice 1 (docs/cli/aos-parity.md).
 *
 * The plane makes every cross-record join (run → routing decision, dispatch, checkpoint, handoff
 * record, Harness envelope) and names the source of each one. This file only prints what it is
 * served: it never joins records itself, and it says "inferred" or "unrecorded" wherever the plane
 * does, so a guessed join never reads as a stored one. `show` embeds that same read and text as its
 * provenance block. The stage, the verification verdict and the task state are printed as the
 * plane serves them; the verdict label uses the web's own pure helper (`orbital.ts`), so the CLI
 * and the UI read one verification identically and neither recomputes it.
 */
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs, stripVTControlCharacters } from "node:util";
import { redactSecrets, type Dispatch, type ModelReadout, type WaitCondition } from "@agent-plane/core";
import type { TaskStreamPayload } from "../../api/src/modules/sse.js";
import type { Scheduler } from "../../api/src/modules/scheduler.js";
import type { TaskContextResponse } from "../../api/src/modules/context.js";
import type {
  Continuation, HandoffProvenance, JoinSource, RoutingDecisionRef, RunProvenance, RunUsage, TaskProvenance,
} from "../../api/src/modules/provenance.js";
import type { Comparison, CompositionBudget, CompositionHistory, SessionDetail, SessionSummary, TaskDetail, TaskEvent, TaskSummary, VerificationEvidence, VerificationView } from "../../web/src/api.js";
// Pure, type-only-importing helpers of the web UI: the same verdict and check wording.
import { verificationCheckView, verificationFromEvent, verificationVerdict } from "../../web/src/orbital.js";
import { budgetLines, fmtMs, STAGE_LABELS, specRows } from "../../web/src/composition-format.js";
import { liveSessions, pendingApprovals, type PendingApproval } from "../../web/src/task-reconcile.js";
import { PlaneError, retryableRead, type PlaneClient } from "./client.js";
import { compositionModelSelection, modelLines, routeModelSelection } from "./model-readout.js";
import { breakdownText, checkBreakdown, checkEstimate, checkRecorded, estimateText, recordedText } from "./estimate.js";
import { checkReviews, reviewLoop, reviewsText, startRound } from "./reviews.js";
import { answerApproval, composedDigest, composeTask, createTask, missingTask, routeTask, runtimeLimitText, runtimeMinutesToMs, startTask, startText } from "./task-actions.js";

export type TaskCapability = "tasks.read" | "sessions.read" | "events.read" | "events.stream" | "routing.read" | "commands.write" | "tasks.start" | "context.read";

export interface TaskDeps {
  /** A client whose credential holds `capability`; resolved lazily so `--help` reads no file. */
  connect(capability: TaskCapability, options: { api?: string; credential?: string }): PlaneClient;
  signal?: AbortSignal;
  input?: NodeJS.ReadableStream;
  out(text: string): void;
  err(text: string): void;
}

export const USAGE = `usage: aos task <command> [options]

Read:
  ls [--attention] [--state <S>] [--stage <S>]
                               tasks, newest first, with the plane's state and stage; --attention
                               keeps stage needs-you (GET /api/tasks; tasks.read)
  show <id>                    one task: goal, state, stage, wait, optional source idea, runs and
                               their models, then the provenance block (GET /api/tasks/:id,
                               GET /api/tasks/:id/provenance, GET /api/tasks for the stage;
                               tasks.read, sessions.read). --json adds "stage" and "provenance"
                               to the served detail, including sourceIdea when available.
  status <id>                  state, stage, pending approvals, last event, verification verdict, and model
                               (tasks.read, events.read, sessions.read for run verification)
  wait <id>                    wait condition, open dispatch and resource status
                               (GET /api/tasks/:id/wait; tasks.read)
  context <id>                 observed context, freshness and continuation evidence
                               (GET /api/tasks/:id/context; context.read)
  notes <id>                   progress and handoff Markdown (GET /api/tasks/:id/files/progress.md,
                               GET /api/tasks/:id/files/handoff.md; tasks.read). --json uses
                               "progress" and "handoff"; handoff is null before a checkpoint.
  approvals <id>               pending requests, with IDs, summaries and tool input (up to 500 characters)
                               (GET /api/tasks/:id, GET /api/tasks/:id/sessions,
                               GET /api/sessions/:id, GET /api/tasks/:id/events;
                               tasks.read, sessions.read, events.read)
  attach <id>                  follow an existing task with interactive approvals and a result summary
                               (tasks.read, sessions.read, events.read, events.stream, and
                               commands.write to answer approvals). Ctrl+C detaches.
  events <id> [--follow]       the task's activity, oldest first (GET /api/tasks/:id/events;
                               events.read). --follow reconnects automatically and exits when the
                               task reaches stage done (GET /api/tasks/:id/events/stream;
                               events.stream). With --json, --follow prints NDJSON: one served
                               event row per line, then one stream frame per line.
  verdict <id>                 the last ended run's verification: the plane's passed flag, read as
                               passed, failed or blocked, with each check (GET /api/tasks/:id and
                               GET /api/tasks for the stage, then
                               GET /api/sessions/:id for a Harness run or, for a legacy run, its
                               verification.result event from GET /api/tasks/:id/events;
                               tasks.read, sessions.read, events.read)
  composition <id>             recorded composition attempts, revisions and task budget
                               (GET /api/tasks/:id/composition and
                               GET /api/tasks/:id/composition/budget; tasks.read)
  comparison <id>              candidate runs and the recorded winner, if any
                               (GET /api/tasks/:id/comparison; tasks.read)
  routing <id>                 recorded routing decisions and candidate eligibility
                               (GET /api/tasks/:id/routing; routing.read)
  provenance <id>              where each run came from: routing decision, launch (operator,
                               scheduler dispatch, handoff, compare/race), the run it continues,
                               and every handoff, each join labelled with its source
                               (GET /api/tasks/:id/provenance, API 2.12; sessions.read)
  reviews <id>                 reviews of this task by another assistant, bound to the commit each
                               one read: the plane's verdict and its reasons, findings, criteria
                               (GET /api/tasks/:id/reviews, API 2.48; tasks.read)
  estimate <id> [--deadline <iso>] [--approval-required] [--assistant <id>]
                               the plane's ADVISORY run estimate and scheduling recommendation:
                               runtime, model, effort, duration and token ranges, wait until
                               start, approval wait, and API spend, API-equivalent and
                               subscription quota on separate lines (GET /api/tasks/:id/estimate,
                               API 2.15; routing.read). --assistant asks a what-if.
  estimate <id> --recorded     the estimate stored at each run's start beside what the run then
                               recorded (GET /api/tasks/:id/estimates/recorded, API 2.16;
                               routing.read)
  estimate <id> --breakdown    the ADVISORY parent estimate of a task and its subtasks: each
                               subtask's own estimate, handoff, retry and verification overhead
                               measured from ended tasks, and totals that are "unknown" with a
                               reason wherever evidence is missing (GET /api/tasks/:id/estimate/breakdown,
                               API 2.30; routing.read)

Write:
  new "<goal>" [--repo <alias-or-path>] [--run-as agent] [--idempotency-key <key>]
                               create an unstarted task (POST /api/tasks; commands.write).
                               --repo takes an mcp.repos alias or allowlisted absolute path.
                               The working directory is never used as the repository.
                               --run-as agent requires a repository and a configured agent user.
                               Prints the task ID, or {"taskId":"…"} with --json. For an
                               ambiguous failure, retry with the reported key, same arguments,
                               plane and credential within the key's retention window.
  route <id> [--assistant <id>] [--model <id>]
                               preview routing for an existing task (POST /api/tasks/:id/route; commands.write).
                               Records a routing decision. --model also previews the composition and its digest.
  review <id> [--assistant <id>]
                               start a read-only review of the task's finished commit
                               (POST /api/tasks/:id/reviews; commands.write). The plane picks an
                               assistant of another model vendor. Naming one accepts a review that
                               may not be independent. Read the result with task reviews.
  fix <id> [--assistant <id>]  start a task that fixes what the newest review of this task found,
                               from the reviewed commit (GET /api/tasks/:id/reviews,
                               POST /api/tasks/:id/reviews/:id/fix, API 2.49; tasks.read,
                               commands.write). By default the assistant that did the work fixes it.
                               Review the new task when it ends.
  review-loop <id>             review, fix and review again until a review passes, at most 3 reviews
                               (POST /api/tasks/:id/review-loop, API 2.52; commands.write). It stops
                               early when a fix does not help or its token limit is used up. It may be
                               asked for before the task ends, and it merges nothing.
  review-loop <id> --stop      start nothing more; the step that runs now ends by itself
                               (POST /api/tasks/:id/review-loop/stop; commands.write)
  run-now <id>                 wake a waiting task using its current generation (GET /api/tasks/:id/wait,
                               POST /api/tasks/:id/run-now, GET /api/tasks/:id; tasks.read,
                               commands.write). Reports the dispatch phase and observed task state.
  restart <id>                 continue a task offered crash recovery (POST /api/tasks/:id/restart;
                               commands.write). Check task wait for the dispatch status.
  handoff <id> [--to <id>]     transfer a task (POST /api/tasks/:id/handoff; commands.write).
  handoffs <id>                show transfer history (GET /api/tasks/:id/handoffs; tasks.read).
  checkpoint <id> [--list]     take a checkpoint (POST /api/tasks/:id/checkpoint; commands.write).
                               With --list, read checkpoints (GET /api/tasks/:id/checkpoints; tasks.read).
  stop <id>                    request task cancellation (POST /api/tasks/:id/cancel; commands.write).
                               Use task show to check the resulting state.
  approve <id> --request <request-id>
  deny <id> --request <request-id>
                               submit a decision (POST /api/tasks/:id/input; commands.write).
                               Use task approvals to find the request ID and check its current state.
  compose <id> [--assistant <id>] [--model <id>]
                               preview the plan, policy and confirmation digest without starting
                               a run (POST /api/tasks/:id/compose; commands.write).
  start <id> [--assistant <id>] [--model <id>] [--max-runtime <minutes>] [--digest <sha256:…>]
                               start an existing CREATED task (POST /api/tasks/:id/start; tasks.start).
                               The plane routes at start. --assistant requests an override and
                               --digest confirms a reviewed composition. Retry with the same
                               arguments, plane and credential to reuse the start key.
                               --max-runtime tightens the per-run limit; time awaiting approval
                               is not counted. Model and runtime overrides change the digest.

Options:
  --json                       print the plane's response body as served (show and verdict: the
                               served reads, combined under named keys). Status combines its
                               reads. Route with --model includes routing and composition.
  --api <origin>               plane origin on loopback (default: workspace config, or AOS_API_URL)
  --credential <path>          bearer credential file (default: the workspace's, or AOS_CREDENTIAL_FILE)

Join sources: a stored key (execution_request, dispatch, handoff_record, handoff_envelope,
checkpoint), "inferred" (no key exists, so the plane followed the stated rule printed below the
runs), or "unrecorded" (nothing names it; never back-filled).

Exit codes: 0 ok, 1 failure (including an unknown task or an attached task
that needs further action), 2 usage. A successful preview exits 0 even if no assistant is chosen.`;

/**
 * The routes each command can reach, for `--help` and the parity test. `verdict` reaches the
 * session read for a Harness run and the events read for a legacy one, never both for one run.
 */
export const COMMAND_ROUTES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  ls: ["GET /api/tasks"],
  wait: ["GET /api/tasks/:id/wait"],
  context: ["GET /api/tasks/:id/context"],
  notes: ["GET /api/tasks/:id/files/progress.md", "GET /api/tasks/:id/files/handoff.md"],
  composition: ["GET /api/tasks/:id/composition", "GET /api/tasks/:id/composition/budget"],
  comparison: ["GET /api/tasks/:id/comparison"],
  routing: ["GET /api/tasks/:id/routing"],
  route: ["POST /api/tasks/:id/route"],
  "route --model": ["POST /api/tasks/:id/route", "POST /api/tasks/:id/compose"],
  new: ["POST /api/tasks"],
  compose: ["POST /api/tasks/:id/compose"],
  start: ["POST /api/tasks/:id/start"],
  "start --model": ["POST /api/tasks/:id/compose", "POST /api/tasks/:id/start"],
  "start --max-runtime": ["POST /api/tasks/:id/compose", "POST /api/tasks/:id/start"],
  status: ["GET /api/tasks/:id", "GET /api/tasks", "GET /api/tasks/:id/events", "GET /api/tasks/:id/sessions", "GET /api/sessions/:id"],
  show: ["GET /api/tasks/:id", "GET /api/tasks/:id/provenance", "GET /api/tasks"],
  "run-now": ["GET /api/tasks/:id/wait", "POST /api/tasks/:id/run-now", "GET /api/tasks/:id"],
  restart: ["POST /api/tasks/:id/restart"],
  handoff: ["POST /api/tasks/:id/handoff"],
  handoffs: ["GET /api/tasks/:id/handoffs"],
  checkpoint: ["POST /api/tasks/:id/checkpoint"],
  "checkpoint --list": ["GET /api/tasks/:id/checkpoints"],
  stop: ["POST /api/tasks/:id/cancel"],
  approve: ["POST /api/tasks/:id/input"],
  deny: ["POST /api/tasks/:id/input"],
  approvals: ["GET /api/tasks/:id", "GET /api/tasks/:id/sessions", "GET /api/sessions/:id", "GET /api/tasks/:id/events"],
  events: ["GET /api/tasks/:id/events"],
  "events --follow": ["GET /api/tasks/:id/events/stream", "GET /api/tasks/:id/events"],
  attach: ["GET /api/tasks/:id/events/stream", "GET /api/tasks/:id/events", "GET /api/tasks/:id", "GET /api/tasks",
    "GET /api/tasks/:id/sessions", "GET /api/sessions/:id", "POST /api/tasks/:id/input"],
  verdict: ["GET /api/tasks/:id", "GET /api/tasks", "GET /api/sessions/:id", "GET /api/tasks/:id/events"],
  provenance: ["GET /api/tasks/:id/provenance"],
  reviews: ["GET /api/tasks/:id/reviews"],
  review: ["POST /api/tasks/:id/reviews"],
  fix: ["GET /api/tasks/:id/reviews", "POST /api/tasks/:id/reviews/:id/fix"],
  "review-loop": ["POST /api/tasks/:id/review-loop"],
  "review-loop --stop": ["POST /api/tasks/:id/review-loop/stop"],
  estimate: ["GET /api/tasks/:id/estimate"],
  "estimate --recorded": ["GET /api/tasks/:id/estimates/recorded"],
  "estimate --breakdown": ["GET /api/tasks/:id/estimate/breakdown"],
});

const SOURCES: readonly JoinSource[] = ["execution_request", "dispatch", "handoff_record", "handoff_envelope", "checkpoint", "inferred", "unrecorded"];

/**
 * A shape check, not a contract validator (tlm-02a ships none): enough that a plane older than
 * API 2.12, or a body of another shape, is refused instead of printed as if it were provenance.
 */
export function checkProvenance(body: unknown, taskId: string): TaskProvenance {
  const fail = (why: string) => { throw new PlaneError(`The plane's provenance for ${taskId} is not the API 2.12 shape, so nothing is shown: ${why}`); };
  if (typeof body !== "object" || body === null || Array.isArray(body)) return fail("not an object");
  const p = body as Partial<TaskProvenance>;
  if (p.taskId !== taskId) fail(`taskId is ${JSON.stringify(p.taskId)}`);
  if (!Array.isArray(p.runs)) fail("runs is not a list");
  if (!Array.isArray(p.handoffs)) fail("handoffs is not a list");
  if (typeof p.owner !== "object" || p.owner === null) fail("owner is missing");
  if (typeof p.inferenceRules !== "object" || p.inferenceRules === null) fail("inferenceRules is missing");
  for (const r of p.runs!) {
    if (typeof r?.runId !== "string" || !r.routingDecision || !SOURCES.includes(r.routingDecision.source)) fail(`run ${JSON.stringify(r?.runId)} has no labelled routing decision`);
    if (r.continuedFrom && !SOURCES.includes(r.continuedFrom.source)) fail(`run ${r.runId} has an unlabelled continuation`);
  }
  for (const h of p.handoffs!) {
    if (typeof h?.id !== "string" || !h.from || !SOURCES.includes(h.from.source)) fail(`handoff ${JSON.stringify(h?.id)} has no labelled source run`);
  }
  return body as TaskProvenance;
}

const or = (v: string | number | null | undefined, none = "-") => (v === null || v === undefined || v === "" ? none : String(v));
const run = (id: string | null, assistant: string | null) => (id ? `run ${id}${assistant ? ` (${assistant})` : ""}` : "no run");
/** How a join is labelled in text: a stored key is named, a guess is called a guess. */
const via = (source: JoinSource) => (source === "inferred" ? "INFERRED" : source === "unrecorded" ? "UNRECORDED" : `via ${source}`);

function routingText(d: RoutingDecisionRef): string {
  if (d.id === null) return `routing: ${via(d.source)} (no decision names this run)`;
  return `routing: decision #${d.id} chose ${or(d.chosenAssistantId)} at ${or(d.at)} [${via(d.source)}]`;
}

function launchText(r: RunProvenance): string {
  const l = r.launch;
  switch (l.kind) {
    case "scheduler": return `launch: scheduler dispatch ${or(l.dispatch?.id)} (origin ${or(l.dispatch?.origin)}, phase ${or(l.dispatch?.phase)}, generation ${or(l.dispatch?.generation)})`;
    case "handoff": return `launch: handoff (trigger ${or(l.handoffTrigger)})`;
    case "parallel": return "launch: compare/race candidate";
    default: return "launch: operator start";
  }
}

function continuationText(c: Continuation | null): string {
  if (!c) return "continues: nothing (fresh start)";
  const refs = [c.checkpointId && `checkpoint ${c.checkpointId}`, c.handoffId && `handoff ${c.handoffId}`, c.envelopeId && `envelope ${c.envelopeId}`].filter(Boolean);
  return `continues: ${run(c.runId, c.assistantId)} [${via(c.source)}]${refs.length ? ` · ${refs.join(" · ")}` : ""}`;
}

const pct = (share: number | null) => (share === null ? "share unknown" : `${Math.round(share * 1000) / 10}% of input read from cache`);
/** API 2.25 tokens; a field the run did not report prints as "-", never 0. */
function usageText(u: RunUsage | null): string {
  if (!u) return "tokens: not reported";
  return `tokens: in ${or(u.inputTokens)} · out ${or(u.outputTokens)} · cache reads ${or(u.cacheReadTokens)} (${pct(u.cacheReadShare)})`;
}

/** API 2.25 evidence lines; absent on an older plane, so nothing is printed for them. */
function evidenceLines(r: RunProvenance): string[] {
  const lines: string[] = [];
  if (r.verification !== undefined) {
    const v = r.verification;
    lines.push(v
      ? `verification: ${v.verificationRunId} ${v.state}${v.passed === null ? "" : v.passed ? " PASSED" : " FAILED"} · ${v.testedSha ? `tested ${v.testedSha.slice(0, 12)}, ${v.freshness}${v.staleReasons.length ? ` (${v.staleReasons.join(", ")})` : ""}` : "tested revision unrecorded"}`
      : "verification: none");
  }
  if (r.executionAttempt !== undefined) {
    const a = r.executionAttempt;
    lines.push(a ? `attempt: ${a.attemptId} (${a.kind}, ${a.state}${a.exitProof ? `, exit ${a.exitProof}` : ""})` : "attempt: none recorded");
  }
  if (r.usage !== undefined) lines.push(usageText(r.usage));
  return lines.map((l) => `     ${l}`);
}

function runLines(r: RunProvenance, n: number): string[] {
  const path = r.executionPath === "harness"
    ? `harness (request ${or(r.executionRequestId)}, attempt ${or(r.attempt)})`
    : "legacy (no execution request)";
  return [
    `  ${n}. run ${r.runId} · ${r.assistantId} · ${path}`,
    `     started ${r.startedAt} · ${r.endedAt ? `ended ${r.endedAt}` : "not ended"} · settled by ${or(r.settlementOwner)}`,
    `     ${launchText(r)} · prompt ${or(r.promptSource, "not recorded")}${r.compositionRevisionId ? ` · composition ${r.compositionRevisionId}` : ""}`,
    `     ${routingText(r.routingDecision)}`,
    `     ${continuationText(r.continuedFrom)}`,
    ...evidenceLines(r),
  ];
}

function handoffLines(h: HandoffProvenance): string[] {
  const envelope = h.envelope
    ? `envelope ${h.envelope.id} (${h.envelope.state}${h.envelope.claimedByRequestId ? `, claimed by request ${h.envelope.claimedByRequestId}` : ", unclaimed"})`
    : "no envelope";
  return [
    `  ${h.id} · ${h.record === "envelope_only" ? "Harness envelope with no handoff record" : `trigger ${or(h.trigger)}`} · at ${h.at} · ${h.closed ? "closed" : "OPEN: no successor has started"}`,
    `     from ${run(h.from.runId, h.from.assistantId)} [${via(h.from.source)}] -> to ${run(h.to.runId, h.to.assistantId)}`,
    `     checkpoint ${or(h.checkpointId)} · ${envelope}${h.successorRoutingDecisionId !== null ? ` · successor decision #${h.successorRoutingDecisionId}` : ""}`,
  ];
}

/** Text for `aos task provenance`. Pure: the body is printed, never re-derived. */
export function provenanceText(p: TaskProvenance): string {
  const owner = p.owner.kind === "autopilot"
    ? `autopilot attempt ${p.owner.attemptId} (item ${p.owner.itemId}, attempt ${p.owner.attemptNo}, ${p.owner.state})`
    : "operator";
  const lines = [
    `Task ${p.taskId} · mode ${p.mode} · owner ${owner} · run as ${or(p.owner.runAs)}`,
    "",
    p.runs.length ? `Runs (${p.runs.length}):` : "Runs: none (the task has not started)",
    ...p.runs.flatMap((r, i) => runLines(r, i + 1)),
    "",
    p.handoffs.length ? `Handoffs (${p.handoffs.length}):` : "Handoffs: none",
    ...p.handoffs.flatMap(handoffLines),
  ];
  if (p.usage) lines.push("", `Task ${usageText(p.usage.runsReporting ? p.usage : null)} · from ${p.usage.runsReporting} of ${p.usage.runsTotal} runs`);
  if (p.autopilot) {
    const a = p.autopilot;
    lines.push("", `Autopilot attempt ${a.attemptId}:`);
    if (a.acceptance.length === 0) lines.push("  acceptance: no run yet");
    for (const x of a.acceptance) lines.push(`  acceptance run ${x.runNo} · ${x.state} at ${x.sha ? x.sha.slice(0, 12) : "no SHA"}${x.reason ? ` · ${x.reason}` : ""}`);
    const pub = a.publication;
    lines.push(pub
      ? `  publication ${pub.publicationId} · ${pub.state} · verified ${pub.verifiedSha.slice(0, 12)} on ${pub.head}${pub.prNumber !== null ? ` · PR #${pub.prNumber}` : ""}`
      : "  publication: none yet");
  }
  const sources = [
    ...p.runs.flatMap((r) => [r.routingDecision.source, r.continuedFrom?.source]),
    ...p.handoffs.map((h) => h.from.source),
  ];
  if (sources.includes("inferred")) {
    lines.push("", "INFERRED joins have no stored key; the plane followed these rules:");
    for (const [name, rule] of Object.entries(p.inferenceRules)) lines.push(`  ${name}: ${rule}`);
  }
  if (sources.includes("unrecorded")) lines.push("", "UNRECORDED joins: no record names them, and the plane does not guess.");
  return lines.join("\n");
}

const or2 = (v: string | null | undefined) => (v === null || v === undefined || v === "" ? "-" : v);
const json = (value: unknown) => JSON.stringify(value, null, 2);

function table(rows: string[][]): string {
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? "").length)));
  return rows.map((r) => r.map((c, i) => (i === r.length - 1 ? c : c.padEnd(widths[i]!))).join("  ").trimEnd()).join("\n");
}

const oneLine = (text: string, max = 72) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};
const stageText = (t: { stage?: { value: string; rule: string } }) => (t.stage ? `${t.stage.value} (${t.stage.rule})` : "- (plane predates API 2.9)");
const waitText = (w: TaskSummary["wait"]) => (w ? `${w.kind} ${w.state}${w.notBefore ? ` until ${w.notBefore}` : ""}` : "none");

/** Text for `aos task ls`. */
export function taskListText(tasks: readonly TaskSummary[]): string {
  if (tasks.length === 0) return "No tasks.";
  return table([
    ["ID", "STATE", "STAGE", "UPDATED", "GOAL"],
    ...tasks.map((t) => [t.id, t.state, t.stage?.value ?? "-", t.updatedAt, oneLine(t.goal)]),
  ]);
}

/** Text for `aos task show`: the detail as served, then provenanceText for the same task. */
export function taskShowText(t: TaskDetail, stage: TaskSummary["stage"] | undefined, p: TaskProvenance): string {
  const lines = [
    `Task ${t.id}`,
    `  goal: ${t.goal}`,
    `  state ${t.state}${t.activity_phase ? ` · phase ${t.activity_phase}` : ""} · stage ${stageText({ stage })} · profile ${t.profile}`,
    `  repo ${or2(t.repo_path)}${t.branch ? ` · branch ${t.branch}` : ""} · wait ${waitText(t.wait)}`,
  ];
  if (t.sourceIdea) {
    lines.push(`  Source idea: ${stripVTControlCharacters(t.sourceIdea.ideaId)} · Revision ${t.sourceIdea.revision}`);
  }
  const constraints = t.envelope?.constraints ?? [];
  if (constraints.length) lines.push(`  constraints: ${constraints.join("; ")}`);
  if (t.verification?.evidence) lines.push(`  ${evidenceText(t.verification.evidence)}`);
  lines.push("", t.runs.length ? `Runs (${t.runs.length}):` : "Runs: none");
  for (const r of t.runs) {
    const m = r.modelIdentity;
    const model = m ? `model ${or2(m.resolvedModelId ?? m.requestedSelector)}${m.resolvedModelId ? ` (${m.resolvedSource})` : m.requestedSelector ? " (requested; none reported)" : ""}` : "model -";
    lines.push(`  ${r.id} · ${r.assistant_id} · ${r.state} · started ${r.started_at} · ${r.ended_at ? `ended ${r.ended_at}` : "not ended"} · ${model}`);
  }
  lines.push("", "Provenance:", ...provenanceText(p).split("\n").map((l) => (l ? `  ${l}` : l)));
  return lines.join("\n");
}

/** One event as a text line; live stream events and served rows read the same. */
export function eventLine(e: { ts: string; runId: string; assistantId?: string | null; type: string; summary: string }): string {
  return `${e.ts}  ${e.runId}${e.assistantId ? ` (${e.assistantId})` : ""}  ${e.type}  ${oneLine(e.summary, 120)}`;
}

export interface TaskVerdict {
  taskId: string;
  state: string;
  stage: TaskSummary["stage"] | null;
  /** The last run, or null when the task has none. */
  run: { id: string; assistantId: string; state: string; endedAt: string | null } | null;
  /** Where the verification was read: the Harness session result, or a legacy run's event. */
  source: "session" | "event" | null;
  outcome: string | null;
  verification: VerificationView | null;
  /** The web's `verificationVerdict` of `verification`; null when there is none. */
  verdict: ReturnType<typeof verificationVerdict> | null;
  /** API 2.22: the tested revision of this run's verification, when the task read serves it for this run. */
  evidence?: VerificationEvidence;
}

/** One line for the tested revision and its freshness, exactly as the plane published them. */
export function evidenceText(e: VerificationEvidence): string {
  const freshness = e.freshness === "stale" ? `stale: ${e.staleReasons.join(", ").replaceAll("_", " ")}` : e.freshness;
  const tested = e.testedSha ? `tested ${e.testedSha.slice(0, 12)} (${freshness})` : `tested revision unrecorded (${freshness})`;
  const verifier = e.verifier === "worktree-scripts" ? "; checks from the worktree's own scripts" : "";
  return `Evidence: ${tested}${verifier}; as of plane records, worktree not probed`;
}

/** Text for `aos task verdict`. */
export function verdictText(v: TaskVerdict): string {
  const head = `Task ${v.taskId} · state ${v.state} · stage ${stageText({ stage: v.stage ?? undefined })}`;
  if (!v.run) return `${head}\nNo run yet, so no verdict.`;
  const run = `Run ${v.run.id} (${v.run.assistantId}) · ${v.run.state}${v.source === "session" ? " · Harness session" : v.source === "event" ? " · legacy run" : ""}${v.outcome ? ` · outcome ${v.outcome}` : ""}`;
  if (!v.run.endedAt) return `${head}\n${run}\nThe last run has not ended, so there is no verdict yet.`;
  if (!v.verification || !v.verdict) return `${head}\n${run}\nNo verification recorded for this run.`;
  const extra = [v.verdict.blocked && v.verdict.label !== "blocked" ? `${v.verdict.blocked} blocked` : "", v.verdict.skipped ? `${v.verdict.skipped} skipped` : ""].filter(Boolean).join(", ");
  const checks = v.verification.checks.map((c) => {
    const view = verificationCheckView(c);
    return [`  ${view.label}`, c.name, view.required ? "required" : "not required", oneLine(view.detail, 100)];
  });
  return [head, run, `Verification: ${v.verdict.label.toUpperCase()}${extra ? ` (${extra})` : ""}`,
    ...(v.evidence ? [evidenceText(v.evidence)] : []), ...(checks.length ? [table(checks)] : ["  no checks"])].join("\n");
}

type RouteResponse = Awaited<ReturnType<typeof routeTask>>;
type RoutingDecision = { chosen: string | null; at: string; explanation: RouteResponse };

function routingExplanationText(chosen: string | null | undefined, explanation: RouteResponse, showModel = true): string {
  return [
    `${chosen ?? "no assistant chosen"} · ${explanation.ruleFired}`,
    explanation.origin && `  Origin: ${explanation.origin}`,
    explanation.userOverride && `  Override: ${explanation.userOverride}`,
    explanation.tieBreaker && `  Tie-break: ${explanation.tieBreaker}`,
    ...(showModel && chosen ? modelLines(routeModelSelection(explanation)) : []),
    ...(explanation.candidates ?? []).map(candidate =>
      `  ${candidate.assistantId}: ${candidate.passedFilters ? "eligible" : candidate.filterFailures.join(", ") || "ineligible"}`),
  ].filter(Boolean).join("\n");
}

function routingHistoryText(history: RoutingDecision[]): string {
  if (!history.length) return "No routing decisions recorded.";
  return history.map(({ chosen, at, explanation }) =>
    `${at} · ${routingExplanationText(chosen, explanation)}`).join("\n\n");
}

interface TaskWaitReadout {
  condition: WaitCondition | null;
  openDispatch: Dispatch | null;
  resourceWait?: ReturnType<Scheduler["resourceWaitStatus"]> | null;
  resourceClaim?: ReturnType<Scheduler["claim"]> | null;
  attempts?: ReturnType<Scheduler["attemptsOf"]>;
  schedulerEnabled: boolean;
}

function waitReadoutText(readout: TaskWaitReadout): string {
  const { condition, openDispatch, resourceWait, resourceClaim, attempts } = readout;
  const lines = [`Scheduler: ${readout.schedulerEnabled ? "enabled" : "disabled"}`];
  if (condition) {
    lines.push(`Wait: ${condition.kind} · ${condition.state} · generation ${condition.generation}`,
      `Reason: ${condition.reason}`, `Not before: ${condition.notBefore}`);
    if (condition.dependsOn?.length) lines.push(`Dependencies: ${condition.dependsOn.join(", ")}`);
    for (const blocker of condition.blockers ?? []) {
      lines.push(`Quota: ${blocker.assistantId} · ${blocker.reason} · retry at ${blocker.retryAt}`);
    }
  } else {
    lines.push("No wait condition.");
  }
  if (openDispatch) lines.push(`Open dispatch: ${openDispatch.dispatch_id} · ${openDispatch.phase} · ${openDispatch.origin}`);
  if (resourceWait) {
    lines.push(`Resource: ${resourceWait.resource} · ${resourceWait.blockedBy} · ${resourceWait.availableUnits} available, ${resourceWait.units} needed`);
    if (resourceWait.blockedReason) lines.push(`Resource detail: ${resourceWait.blockedReason}`);
    if (resourceWait.queuePosition > 0) lines.push(`Queue position: ${resourceWait.queuePosition}/${resourceWait.queueLength}`);
  }
  if (resourceClaim) lines.push(`Resource claim: ${resourceClaim.resource} · ${resourceClaim.units} units`);
  for (const attempt of attempts ?? []) {
    lines.push(`Attempt: ${attempt.attemptId} · ${attempt.kind} · ${attempt.state}${attempt.assistantId ? ` · ${attempt.assistantId}` : ""}`);
  }
  return stripVTControlCharacters(lines.join("\n"));
}

function compositionPreviewText(preview: Awaited<ReturnType<typeof composeTask>>): string {
  const { outcome, compositionDigest, decision, specDraft } = preview;
  const status = outcome.status === "composed" ? outcome.status : `${outcome.status} · ${outcome.reason}`;
  const lines = [`Composition: ${status}`, `Digest: ${compositionDigest ?? "unavailable"}`];
  lines.push(...modelLines(compositionModelSelection(preview)));
  if (outcome.status === "failed" && outcome.detail) lines.push(`Detail: ${outcome.detail}`);
  if (specDraft) {
    const fallbacks = specDraft.model.fallbacks.map(model => model.id);
    if (fallbacks.length) lines.push(`Model fallbacks: ${fallbacks.join(", ")}`);
    lines.push("", ...specRows(specDraft).filter(row => row.label !== "Model").map(({ label, value, method }) =>
      label === "Runtime cap" ? runtimeLimitText(preview.maxRuntimeMs) : `${label}: ${value}${method ? ` (${method})` : ""}`));
  }
  lines.push("", ...decision.stages.map(({ stage, chosen, why }) =>
    `${STAGE_LABELS[stage]}: ${chosen.length ? `${chosen.join(", ")} · ` : ""}${why}`));
  return stripVTControlCharacters(lines.join("\n"));
}

function contextText(context: TaskContextResponse): string {
  const { observation, autoCompaction, continuation } = context;
  const lines = [context.status === "known" ? "Context: known" : "Context: unavailable"];
  if (context.reason) lines.push(`Reason: ${context.reason}`);
  if (context.sessionId) lines.push(`Session: ${context.sessionId}`);
  if (observation) {
    lines.push(`Observation: ${observation.freshness} · ${observation.observedAt}`);
    lines.push(observation.occupancyTokens === undefined ? "Occupancy: unavailable"
      : `Occupancy: ${observation.occupancyTokens} tokens (${observation.occupancySource})`);
    lines.push(observation.effectiveWindowTokens === undefined ? "Effective window: unavailable"
      : `Effective window: ${observation.effectiveWindowTokens} tokens (${observation.effectiveWindowSource})`);
    if (observation.advertisedMaxTokens !== undefined) lines.push(`Advertised maximum: ${observation.advertisedMaxTokens} tokens`);
    if (observation.pressure !== undefined) lines.push(`Pressure: ${(observation.pressure * 100).toFixed(1)}%`);
  }
  if (autoCompaction?.observed) lines.push(`Automatic compactions observed: ${autoCompaction.count}`);
  if (continuation) {
    lines.push(`Continuations: ${continuation.number}/${continuation.limit} · ${continuation.reason}`);
    if (continuation.checkpointId) lines.push(`Checkpoint: ${continuation.checkpointId}`);
    if (continuation.waitingReason) lines.push(`Waiting: ${continuation.waitingReason}`);
  }
  return stripVTControlCharacters(lines.join("\n"));
}

function compositionText(history: CompositionHistory, budget: CompositionBudget): string {
  const lines = [`Task ${history.taskId}`, "Composition attempts:"];
  if (!history.attempts.length) lines.push("  No composition attempts recorded.");
  for (const attempt of history.attempts) {
    lines.push(`  ${[attempt.id, attempt.createdAt, attempt.origin, attempt.outcome, attempt.reason,
      attempt.compositionRevisionId ?? attempt.compositionDigest].filter(Boolean).join(" · ")}`);
  }
  if (!history.revisions.length) lines.push("No composition revisions recorded.");
  for (const revision of history.revisions) {
    lines.push(`Revision ${revision.compositionRevisionId} · ${revision.createdAt} · ${revision.bundleDigest}`);
  }
  lines.push(budget.provisional ? "Budget (provisional):" : "Budget:");
  for (const { label, cap, consumed, remaining } of budgetLines(budget)) {
    lines.push(`  ${label}: cap ${cap} · consumed ${consumed.text} · remaining ${remaining.text}`);
  }
  const runtime = budget.caps.max_runtime_ms;
  if (runtime !== undefined) lines.push(`  Runtime cap: ${fmtMs(runtime)} per run`);
  if (budget.exhausted.length) lines.push(`  Exhausted: ${budget.exhausted.join(", ")}`);
  return stripVTControlCharacters(lines.join("\n"));
}

function comparisonText(taskId: string, comparison: Comparison): string {
  const lines = [`Task ${taskId} · Mode: ${comparison.mode}`];
  const decision = comparison.decided;
  if (decision) {
    lines.push(`Decision: ${decision.decidedBy} · ${decision.at}`);
    lines.push(decision.winnerRunId ? `Winner: ${decision.winnerRunId}` : "No winner recorded.");
    if (decision.mergedRef) lines.push(`Merged ref: ${decision.mergedRef}`);
  } else {
    lines.push("No comparison decision recorded.");
  }
  if (!comparison.competitors.length) lines.push("No runs recorded.");
  for (const run of comparison.competitors) {
    const details = [
      run.outcome,
      run.branch && `branch ${run.branch}`,
      run.durationMs != null && `${run.durationMs} ms`,
      run.tests?.passed != null && `${run.tests.passed} tests passed`,
      run.tests?.failed != null && `${run.tests.failed} tests failed`,
      run.diff && `+${run.diff.insertions}/-${run.diff.deletions}`,
    ].filter(Boolean);
    lines.push([run.runId, run.assistantId, run.state, ...details].join(" · "));
  }
  return stripVTControlCharacters(lines.join("\n"));
}

const TERMINAL = new Set(["COMPLETED", "FAILED", "CANCELLED"]);

/** Runs `aos task <argv…>`. Returns the exit code: 0 ok, 1 failure, 2 usage. */
export async function runTask(argv: string[], deps: TaskDeps): Promise<number> {
  let parsed: ReturnType<typeof parse>;
  try { parsed = parse(argv); } catch (e) { deps.err(`${e instanceof Error ? e.message : String(e)}\n\n${USAGE}`); return 2; }
  const { values, positionals } = parsed;
  const [command, arg, ...extra] = positionals;
  if (values.help || command === "help") { deps.out(USAGE); return 0; }
  if (command === undefined) { deps.err(USAGE); return 2; }
  const usage = (text: string) => { deps.err(`${text}\n\n${USAGE}`); return 2; };
  const needsId = ["show", "status", "wait", "context", "notes", "checkpoint", "restart", "handoff", "handoffs", "approvals", "attach", "events", "verdict", "comparison", "composition", "provenance", "reviews", "review", "fix", "review-loop", "estimate", "routing", "route", "compose", "start", "approve", "deny", "stop", "run-now"].includes(command);
  if (command === "new" && !arg?.trim()) return usage('aos task new needs a nonblank goal. Quote goals containing spaces.');
  if (!needsId && command !== "ls" && command !== "new") return usage(`Unknown command: ${command}`);
  if (needsId && !arg) return usage(`aos task ${command} needs a task id`);
  if (command === "ls" && arg) return usage(`aos task ${command} takes no argument`);
  if (extra.length) return usage(`Unexpected argument: ${extra[0]}`);
  const requestId = values.request;
  if (command === "approve" || command === "deny") {
    if (!requestId?.trim() || requestId !== requestId.trim()) {
      return usage(`aos task ${command} requires an explicit --request <request-id> from task approvals`);
    }
  } else if (requestId !== undefined) {
    return usage("--request goes with task approve or deny");
  }
  const suppliedKey = values["idempotency-key"];
  if (suppliedKey !== undefined && (command !== "new" || !/^[A-Za-z0-9._:-]{16,128}$/.test(suppliedKey))) {
    return usage("--idempotency-key goes with task new and accepts 16–128 letters, digits or ._:-");
  }
  const repo = values.repo;
  if (repo !== undefined && (command !== "new" || !repo.trim())) {
    return usage("--repo goes with task new and requires an mcp.repos alias or allowlisted absolute path");
  }
  const runAs = values["run-as"];
  if (runAs !== undefined && (command !== "new" || runAs !== "agent")) {
    return usage("--run-as goes with task new and accepts only agent");
  }
  if (values.to !== undefined && (command !== "handoff" || !values.to.trim() || values.to !== values.to.trim())) {
    return usage("--to requires an assistant id and goes with task handoff");
  }
  if (values.list && command !== "checkpoint") return usage("--list goes with: aos task checkpoint <id> --list");
  if (values.stop && command !== "review-loop") return usage("--stop goes with: aos task review-loop <id> --stop");
  if (values.json && command === "attach") return usage("aos task attach is interactive. For NDJSON, use aos task events <id> --follow --json.");
  if (values.follow && command !== "events") return usage("--follow goes with: aos task events <id> --follow");
  if ((values.attention || values.state || values.stage) && command !== "ls") return usage("--attention, --state and --stage go with: aos task ls");
  if ((values.deadline || values["approval-required"] || values.recorded || values.breakdown) && command !== "estimate") return usage("--deadline, --approval-required, --recorded and --breakdown go with: aos task estimate <id>");
  if (values.assistant !== undefined && !["estimate", "route", "compose", "start", "review", "fix"].includes(command)) return usage("--assistant goes with task estimate, route, compose, start, review or fix");
  if (values.assistant !== undefined && !values.assistant.trim()) return usage("--assistant needs an assistant id");
  if (values.model !== undefined && (!["route", "compose", "start"].includes(command) || !values.model.trim() || values.model !== values.model.trim())) {
    return usage("--model goes with task route, compose or start and needs a model id");
  }
  const runtime = values["max-runtime"];
  const maxRuntimeMs = runtime === undefined ? undefined : runtimeMinutesToMs(runtime);
  if (runtime !== undefined && (command !== "start" || maxRuntimeMs === undefined)) {
    return usage("--max-runtime goes with task start and needs a positive number of minutes");
  }
  if (values.digest !== undefined && (command !== "start" || !/^sha256:[0-9a-f]{64}$/.test(values.digest))) {
    return usage("--digest goes with task start and needs sha256:<64 lowercase hex>");
  }
  if (values.recorded && (values.deadline || values["approval-required"] || values.assistant)) return usage("--recorded shows what was stored; it takes no --deadline, --approval-required or --assistant");
  if (values.breakdown && (values.recorded || values.deadline || values["approval-required"] || values.assistant)) return usage("--breakdown takes no --recorded, --deadline, --approval-required or --assistant");
  const print = (text: string) => deps.out(redactSecrets(text));
  const opts = { api: values.api, credential: values.credential };
  const id = arg ? encodeURIComponent(arg) : "";
  const missing = (e: unknown, what = "") => missingTask(e, arg!, what);

  try {
    switch (command) {
      case "new": {
        const taskId = await createTask(deps.connect("commands.write", opts), arg!.trim(), repo, runAs, suppliedKey);
        print(values.json ? json({ taskId }) : stripVTControlCharacters(taskId));
        return 0;
      }
      case "ls": {
        const body = await deps.connect("tasks.read", opts).request<unknown>("GET", "/api/tasks");
        if (!Array.isArray(body)) throw new PlaneError("GET /api/tasks did not answer with a list");
        let list = body as TaskSummary[];
        if (values.attention) list = list.filter((t) => t.stage?.value === "needs-you");
        if (values.state) list = list.filter((t) => t.state === values.state!.toUpperCase());
        if (values.stage) list = list.filter((t) => t.stage?.value === values.stage);
        print(values.json ? json(list) : taskListText(list));
        return 0;
      }
      case "show": {
        let detail: TaskDetail;
        try { detail = await deps.connect("tasks.read", opts).request<TaskDetail>("GET", `/api/tasks/${id}`); } catch (e) { throw missing(e); }
        let body: unknown;
        try { body = await deps.connect("sessions.read", opts).request<unknown>("GET", `/api/tasks/${id}/provenance`); } catch (e) { throw missing(e, " (or the plane predates API 2.12, which added the provenance read)"); }
        const p = checkProvenance(body, arg!);
        const stage = await stageOf(arg!, deps, opts);
        print(values.json ? json({ ...detail, stage: stage ?? null, provenance: p }) : taskShowText(detail, stage, p));
        return 0;
      }
      case "status": {
        const status = await readTaskStatus(arg!, deps, opts);
        print(values.json ? json(status) : stripVTControlCharacters(taskStatusText(status)));
        return 0;
      }
      case "wait": {
        let body: TaskWaitReadout;
        try {
          body = await deps.connect("tasks.read", opts).request<TaskWaitReadout>("GET", `/api/tasks/${id}/wait`);
        } catch (e) { throw missing(e); }
        if (!body || typeof body.schedulerEnabled !== "boolean" || body.condition === undefined) {
          throw new PlaneError("The plane did not return a task wait readout");
        }
        print(values.json ? json(body) : waitReadoutText(body));
        return 0;
      }
      case "context": {
        let body: TaskContextResponse;
        try {
          body = await deps.connect("context.read", opts).request<TaskContextResponse>("GET", `/api/tasks/${id}/context`);
        } catch (e) { throw missing(e); }
        if (body?.status !== "known" && body?.status !== "unavailable") {
          throw new PlaneError("The plane did not return a task context status");
        }
        print(values.json ? json(body) : contextText(body));
        return 0;
      }
      case "notes": {
        const client = deps.connect("tasks.read", opts);
        const path = `/api/tasks/${id}/files`;
        let progress: string;
        try { progress = await client.markdown(`${path}/progress.md`); } catch (e) { throw missing(e); }
        let handoff: string | null = null;
        try {
          handoff = await client.markdown(`${path}/handoff.md`);
        } catch (e) {
          // The handoff projection is optional until the task has a checkpoint.
          if (!(e instanceof PlaneError && e.status === 404 &&
            e.message.endsWith(": no checkpoint yet — take one first"))) throw missing(e);
        }
        print(values.json ? json({ progress, handoff }) : stripVTControlCharacters(
          `progress.md\n${progress.trimEnd()}\n\nhandoff.md\n${handoff?.trimEnd() ?? "No checkpoint yet."}`,
        ));
        return 0;
      }
      case "restart": {
        const client = deps.connect("commands.write", opts);
        const inspect = "Check aos task wait <task-id> and aos task show <task-id> before retrying.";
        let receipt: { sessionId?: unknown; checkpointId?: unknown; wake?: { outcome?: unknown; dispatchId?: unknown; reason?: unknown } } | null;
        try {
          receipt = await client.request("POST", `/api/tasks/${id}/restart`, { redirect: "error" });
        } catch (e) {
          const status = e instanceof PlaneError ? e.status : undefined;
          const detail = e instanceof Error ? e.message : String(e);
          if (status === 409) throw new PlaneError(`${detail}. ${inspect}`, status);
          if (status === undefined || status === 408 || status >= 500 || (status >= 200 && status < 300)) {
            throw new PlaneError(`Restart outcome is ambiguous: ${detail}. ${inspect}`, status);
          }
          throw missing(e);
        }
        const wake = receipt?.wake;
        if (typeof receipt?.sessionId !== "string" || !receipt.sessionId.trim() ||
            typeof receipt.checkpointId !== "string" || !receipt.checkpointId.trim()) {
          throw new PlaneError(`Restart outcome is ambiguous: the plane did not identify the recovered session and checkpoint. ${inspect}`);
        }
        if (wake?.outcome === "stale" && typeof wake.reason === "string") {
          if (values.json) print(json(receipt));
          throw new PlaneError(`Restart did not dispatch from checkpoint ${receipt.checkpointId}: ${wake.reason}. ${inspect}`);
        }
        if (wake?.outcome !== "dispatched" || typeof wake.dispatchId !== "string" || !wake.dispatchId.trim()) {
          throw new PlaneError(`Restart outcome is ambiguous: the plane did not confirm a dispatch. ${inspect}`);
        }
        print(values.json ? json(receipt) : stripVTControlCharacters(
          `Restart dispatched: ${wake.dispatchId} from checkpoint ${receipt.checkpointId} (recovered session ${receipt.sessionId}).`,
        ));
        return 0;
      }
      case "handoff": {
        const client = deps.connect("commands.write", opts);
        const inspect = "Check aos task handoffs <task-id> and aos task show <task-id> before retrying.";
        let receipt: { runId?: string; assistantId?: string; deferred?: string; resource?: string; units?: number; reason?: string } | null;
        try {
          receipt = await client.request("POST", `/api/tasks/${id}/handoff`, {
            body: values.to === undefined ? {} : { to: values.to },
            redirect: "error",
          });
        } catch (e) {
          const status = e instanceof PlaneError ? e.status : undefined;
          const detail = e instanceof Error ? e.message : String(e);
          if (status === 409) throw new PlaneError(`${detail}. ${inspect}`, status);
          if (status === undefined || status === 408 || status >= 500 || (status >= 200 && status < 300)) {
            throw new PlaneError(`Handoff outcome is ambiguous: ${detail}. ${inspect}`, status);
          }
          throw missing(e);
        }
        let result: string;
        if (receipt?.deferred === "resource" && typeof receipt.resource === "string" && typeof receipt.units === "number") {
          result = `Handoff waiting for capacity on ${receipt.resource} (${receipt.units} units).`;
        } else if (receipt?.deferred === "continuation" && typeof receipt.reason === "string") {
          result = `Handoff waiting for dispatch: ${receipt.reason}`;
        } else if (typeof receipt?.runId === "string" && receipt.runId && typeof receipt.assistantId === "string" && receipt.assistantId) {
          result = `Handoff started run ${receipt.runId} on ${receipt.assistantId}.`;
        } else {
          throw new PlaneError(`Handoff outcome is ambiguous: the plane did not confirm a run or deferral. ${inspect}`);
        }
        print(values.json ? json(receipt) : stripVTControlCharacters(result));
        return 0;
      }
      case "handoffs": {
        const client = deps.connect("tasks.read", opts);
        let rows: Array<{ id: string; at: string; trigger: string; checkpoint_id: string | null; from_assistant: string | null; to_assistant: string | null }>;
        try { rows = await client.request("GET", `/api/tasks/${id}/handoffs`); }
        catch (e) { throw missing(e); }
        if (!Array.isArray(rows)) throw new PlaneError("The plane did not return handoff history");
        print(values.json ? json(rows) : stripVTControlCharacters(rows.map((row) => [
          row.id, row.at, row.trigger,
          `${row.from_assistant ?? "No source assistant recorded"} → ${row.to_assistant ?? "No receiving run recorded"}`,
          row.checkpoint_id ? `checkpoint ${row.checkpoint_id}` : "",
        ].filter(Boolean).join(" · ")).join("\n") || "No handoffs yet."));
        return 0;
      }
      case "checkpoint": {
        if (values.list) {
          const client = deps.connect("tasks.read", opts);
          let checkpoints: Array<{ id: string; reason: string; at: string; gitRef: string | null }>;
          try { checkpoints = await client.request("GET", `/api/tasks/${id}/checkpoints`); }
          catch (e) { throw missing(e); }
          if (!Array.isArray(checkpoints)) throw new PlaneError("The plane did not return a checkpoint list");
          print(values.json ? json(checkpoints) : stripVTControlCharacters(
            checkpoints.map((cp) => [cp.id, cp.at, cp.reason, cp.gitRef].filter(Boolean).join(" · ")).join("\n")
              || "No checkpoints yet.",
          ));
          return 0;
        }
        const client = deps.connect("commands.write", opts);
        const inspect = "Check aos task checkpoint <task-id> --list before taking another checkpoint.";
        let receipt: { id?: unknown } | null;
        try {
          receipt = await client.request("POST", `/api/tasks/${id}/checkpoint`, { redirect: "error" });
        } catch (e) {
          const status = e instanceof PlaneError ? e.status : undefined;
          if (status === undefined || status === 408 || status >= 500 || (status >= 200 && status < 300)) {
            const detail = e instanceof Error ? e.message : String(e);
            throw new PlaneError(`Checkpoint outcome is ambiguous: ${detail}. ${inspect}`, status);
          }
          throw missing(e);
        }
        if (typeof receipt?.id !== "string" || !receipt.id.trim()) {
          throw new PlaneError(`Checkpoint outcome is ambiguous: the plane did not return a checkpoint ID. ${inspect}`);
        }
        print(values.json ? json(receipt) : stripVTControlCharacters(`Checkpoint: ${receipt.id}`));
        return 0;
      }
      case "run-now": {
        const reader = deps.connect("tasks.read", opts);
        let wait: TaskWaitReadout;
        try { wait = await reader.request<TaskWaitReadout>("GET", `/api/tasks/${id}/wait`); }
        catch (e) { throw missing(e); }
        const generation = wait?.condition?.generation;
        if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 1) {
          throw new PlaneError("The plane did not report a wait generation. Check aos task wait <task-id>.");
        }

        const writer = deps.connect("commands.write", opts);
        const inspect = "Check aos task wait <task-id> before trying again.";
        let receipt: { outcome?: unknown; dispatchId?: unknown } | null;
        try {
          receipt = await writer.request("POST", `/api/tasks/${id}/run-now`, {
            body: { generation }, redirect: "error",
          });
        } catch (e) {
          const status = e instanceof PlaneError ? e.status : undefined;
          const detail = e instanceof Error ? e.message : String(e);
          if (status === 409 && e instanceof PlaneError) {
            throw new PlaneError(`${detail}${e.reason ? `: ${e.reason}` : ""}. ${inspect}`, status);
          }
          if (status === undefined || status === 408 || status >= 500 || (status >= 200 && status < 300)) {
            throw new PlaneError(`Run-now outcome is ambiguous: ${detail}. ${inspect}`, status);
          }
          throw e;
        }
        if (receipt?.outcome !== "dispatched" || typeof receipt.dispatchId !== "string" || !receipt.dispatchId.trim()) {
          throw new PlaneError(`Run-now outcome is ambiguous: the plane did not return a dispatch ID. ${inspect}`);
        }

        let detail: TaskDetail | undefined;
        try { detail = await reader.request<TaskDetail>("GET", `/api/tasks/${id}`); }
        catch { deps.err("The plane accepted the dispatch, but the status read failed. Check aos task show <task-id>."); }
        const dispatch = detail?.dispatches?.find(row => row.dispatch_id === receipt.dispatchId) ?? null;
        const state = detail?.state ?? null;
        print(values.json ? json({ ...receipt, dispatch, state }) : stripVTControlCharacters([
          `Dispatch: ${receipt.dispatchId} · ${dispatch?.phase ?? "phase unavailable"}`,
          dispatch?.reason ? `Reason: ${dispatch.reason}` : "",
          `Task state: ${state ?? "unavailable"}`,
        ].filter(Boolean).join("\n")));
        return 0;
      }
      case "stop": {
        const client = deps.connect("commands.write", opts);
        const inspect = "Check aos task show <task-id> for status.";
        let receipt: { ok?: unknown } | null;
        try {
          receipt = await client.request("POST", `/api/tasks/${id}/cancel`, { redirect: "error" });
        } catch (e) {
          const status = e instanceof PlaneError ? e.status : undefined;
          const detail = e instanceof Error ? e.message : String(e);
          if (status === 409) throw new PlaneError(`${detail}. ${inspect}`, status);
          if (status === undefined || status === 408 || status >= 500 || (status >= 200 && status < 300)) {
            throw new PlaneError(`Stop outcome is ambiguous: ${detail}. ${inspect}`, status);
          }
          throw e;
        }
        if (receipt?.ok !== true) throw new PlaneError(`Stop outcome is ambiguous: the plane did not confirm it. ${inspect}`);
        print(values.json ? json(receipt) : stripVTControlCharacters(`Stop request accepted for ${arg}. ${inspect}`));
        return 0;
      }
      case "approve":
      case "deny": {
        const approved = command === "approve";
        const receipt = await answerApproval(deps.connect("commands.write", opts), arg!, requestId!, approved);
        print(values.json ? json(receipt) : stripVTControlCharacters(
          `Plane accepted the ${approved ? "approval" : "denial"} for request ${requestId}.`,
        ));
        return 0;
      }
      case "approvals": {
        const approvals = await readApprovals(arg!, deps, opts);
        print(values.json ? json({ taskId: arg, approvals }) :
          approvals.map(approvalText).join("\n") || "No pending approvals.");
        return 0;
      }
      case "attach":
        return await withTaskInput(deps, async io => taskExitCode(await driveAttachedTask(arg!, deps, opts, io)));
      case "events": {
        if (!values.follow) {
          let rows: TaskEvent[];
          try { rows = await deps.connect("events.read", opts).request<TaskEvent[]>("GET", `/api/tasks/${id}/events`); } catch (e) { throw missing(e); }
          if (values.json) print(json(rows));
          else if (rows.length === 0) print("No activity recorded.");
          else for (const r of rows) print(eventLine({ ts: r.ts, runId: r.run_id, assistantId: r.assistant_id, type: r.type, summary: r.summary }));
          return 0;
        }
        return await followTask(arg!, values.json === true, deps, opts, print);
      }
      case "composition": {
        const client = deps.connect("tasks.read", opts);
        const path = `/api/tasks/${id}/composition`;
        try {
          const [history, budget] = await Promise.all([
            client.request<CompositionHistory>("GET", path),
            client.request<CompositionBudget>("GET", `${path}/budget`),
          ]);
          print(values.json ? json({ history, budget }) : compositionText(history, budget));
        } catch (e) {
          if (e instanceof PlaneError && e.reason === "composer_disabled") throw e;
          throw missing(e);
        }
        return 0;
      }
      case "comparison": {
        let body: Comparison;
        try {
          body = await deps.connect("tasks.read", opts).request<Comparison>("GET", `/api/tasks/${id}/comparison`);
        } catch (e) { throw missing(e); }
        print(values.json ? json(body) : comparisonText(arg!, body));
        return 0;
      }
      case "verdict": {
        const v = await readVerdict(arg!, await taskDetail(arg!, deps, opts), deps, opts);
        print(values.json ? json(v) : verdictText(v));
        return 0;
      }
      case "reviews": {
        let body: unknown;
        try { body = await deps.connect("tasks.read", opts).request<unknown>("GET", `/api/tasks/${id}/reviews`); } catch (e) { throw missing(e, " (or the plane predates API 2.48, which added reviews)"); }
        const r = checkReviews(body, arg!);
        print(values.json ? json(r) : reviewsText(r));
        return 0;
      }
      case "review":
      case "fix": {
        const { receipt, text } = await startRound(command, arg!, values.assistant?.trim(), (capability) => deps.connect(capability, opts));
        print(values.json ? json(receipt) : stripVTControlCharacters(text));
        return 0;
      }
      case "review-loop": {
        const { loop, text } = await reviewLoop(arg!, values.stop ?? false, deps.connect("commands.write", opts));
        print(values.json ? json(loop) : stripVTControlCharacters(text));
        return 0;
      }
      case "estimate": {
        const client = deps.connect("routing.read", opts);
        if (values.recorded) {
          let body: unknown;
          try { body = await client.request<unknown>("GET", `/api/tasks/${id}/estimates/recorded`); } catch (e) { throw missing(e, " (or the plane predates API 2.16, which added recorded estimates)"); }
          const r = checkRecorded(body, arg!);
          print(values.json ? json(r) : recordedText(r));
          return 0;
        }
        if (values.breakdown) {
          let body: unknown;
          try { body = await client.request<unknown>("GET", `/api/tasks/${id}/estimate/breakdown`); } catch (e) { throw missing(e, " (or the plane predates API 2.30, which added the estimate breakdown)"); }
          const b = checkBreakdown(body, arg!);
          print(values.json ? json(b) : breakdownText(b));
          return 0;
        }
        const q = new URLSearchParams();
        if (values.deadline) q.set("deadline", values.deadline);
        if (values["approval-required"]) q.set("approval", "required");
        if (values.assistant) q.set("assistant", values.assistant);
        let body: unknown;
        try { body = await client.request<unknown>("GET", `/api/tasks/${id}/estimate${q.size ? `?${q}` : ""}`); } catch (e) { throw missing(e, " (or the plane predates API 2.15, which added the estimate read)"); }
        const e = checkEstimate(body, arg!);
        print(values.json ? json(e) : estimateText(e));
        return 0;
      }
      case "routing": {
        let history: RoutingDecision[];
        try { history = await deps.connect("routing.read", opts).request<RoutingDecision[]>("GET", `/api/tasks/${id}/routing`); }
        catch (e) { throw missing(e); }
        if (!Array.isArray(history)) throw new PlaneError("The plane did not return a routing history");
        print(values.json ? json(history) : stripVTControlCharacters(routingHistoryText(history)));
        return 0;
      }
      case "compose": {
        const preview = await composeTask(deps.connect("commands.write", opts), arg!, values);
        print(values.json ? json(preview) : compositionPreviewText(preview));
        return 0;
      }
      case "route": {
        const client = deps.connect("commands.write", opts);
        const explanation = await routeTask(client, arg!, values);
        const preview = values.model === undefined ? undefined : await composeTask(client, arg!, values);
        print(values.json ? json(preview ? { routing: explanation, composition: preview } : explanation) :
          stripVTControlCharacters([
            `Task ${arg} · ${routingExplanationText(explanation.chosen, explanation, !preview)}`,
            ...(preview ? [compositionPreviewText(preview)] : []),
            "Routing decision recorded. No run started.",
          ].join("\n")));
        return 0;
      }
      case "start": {
        let digest = values.digest;
        const selection = { ...values, maxRuntimeMs };
        // Confirm the override even on older planes that silently ignore it with the composer off.
        if ((values.model !== undefined || maxRuntimeMs !== undefined) && digest === undefined) {
          const preview = await composeTask(deps.connect("commands.write", opts), arg!, selection);
          digest = composedDigest(preview);
        }
        const result = await startTask(deps.connect("tasks.start", opts), arg!, selection, digest);
        print(values.json ? json(result) : stripVTControlCharacters(startText(result)));
        return 0;
      }
      case "provenance": {
        let body: unknown;
        try { body = await deps.connect("sessions.read", opts).request<unknown>("GET", `/api/tasks/${id}/provenance`); } catch (e) { throw missing(e, " (or the plane predates API 2.12, which added this read)"); }
        const p = checkProvenance(body, arg!);
        print(values.json ? JSON.stringify(p, null, 2) : provenanceText(p));
        return 0;
      }
    }
    return 2;
  } catch (e) {
    deps.err(redactSecrets(stripVTControlCharacters(`aos task ${command}: ${e instanceof Error ? e.message : String(e)}`)));
    return 1;
  }
}

export type TaskConnectOptions = { api?: string; credential?: string };

type TaskStatusRun = TaskDetail["runs"][number] & {
  modelIdentity?: { requestedSource?: ModelReadout["source"]; shadowSuggestion?: string };
};

type TaskStatusDetail = Omit<TaskDetail, "runs"> & {
  runs: TaskStatusRun[];
  stage?: TaskSummary["stage"] | null;
  pendingApprovals?: number;
};

async function taskDetail(taskId: string, deps: TaskDeps, opts: TaskConnectOptions): Promise<TaskStatusDetail> {
  try {
    return await deps.connect("tasks.read", opts).request<TaskStatusDetail>("GET", `/api/tasks/${encodeURIComponent(taskId)}`);
  } catch (e) { throw missingTask(e, taskId); }
}

async function taskEvents(taskId: string, deps: TaskDeps, opts: TaskConnectOptions): Promise<TaskEvent[]> {
  return deps.connect("events.read", opts).request<TaskEvent[]>("GET", `/api/tasks/${encodeURIComponent(taskId)}/events`);
}

type Approval = PendingApproval & { input?: string; inputTruncated?: true };

function approvalInput(input: unknown): Pick<Approval, "input" | "inputTruncated"> {
  if (input === undefined || input === null) return {};
  // Put commands and paths on the terminal as served, including spaces and newlines.
  const fields = typeof input === "object" && !Array.isArray(input) ? Object.entries(input) : [];
  const single = fields.length === 1 ? fields[0] : undefined;
  const rendered = typeof input === "string" ? input
    : single && ["command", "file_path", "filePath", "path"].includes(single[0]) && typeof single[1] === "string" ? single[1]
    : fields.length ? fields.map(([name, value]) => `${name}: ${typeof value === "string" ? value : JSON.stringify(value)}`).join("\n")
    : JSON.stringify(input);
  const characters = Array.from(redactSecrets(stripVTControlCharacters(rendered)));
  return characters.length > 500
    ? { input: characters.slice(0, 500).join(""), inputTruncated: true }
    : { input: characters.join("") };
}

export function approvalText({ requestId, summary, input, inputTruncated }: Approval): string {
  return stripVTControlCharacters([
    `${requestId} · ${summary}`,
    input === undefined ? "Tool input: unavailable" : `Tool input:\n${input}`,
    ...(inputTruncated ? ["[Tool input truncated after 500 characters]"] : []),
  ].join("\n"));
}

export async function readApprovals(
  taskId: string, deps: TaskDeps, opts: TaskConnectOptions, detail?: TaskStatusDetail, events?: TaskEvent[],
): Promise<Approval[]> {
  detail ??= await taskDetail(taskId, deps, opts);
  const sessionsClient = deps.connect("sessions.read", opts);
  const [sessions, rows] = await Promise.all([
    sessionsClient.request<SessionSummary[]>("GET", `/api/tasks/${encodeURIComponent(taskId)}/sessions`),
    events ?? taskEvents(taskId, deps, opts),
  ]);
  const sessionDetails = await Promise.all(liveSessions(sessions).map(session =>
    sessionsClient.request<SessionDetail>("GET", `/api/sessions/${encodeURIComponent(session.sessionId)}`)));
  return pendingApprovals({ state: detail.state, sessions, events: rows, sessionDetails }).map(approval => {
    const event = rows.find(row => row.type === "approval.requested" && row.payload?.requestId === approval.requestId);
    return { ...approval, ...approvalInput(event?.payload?.input) };
  });
}

export async function readTaskStatus(taskId: string, deps: TaskDeps, opts: TaskConnectOptions) {
  const detail = await taskDetail(taskId, deps, opts);
  const events = await taskEvents(taskId, deps, opts);
  const verdict = await readVerdict(taskId, detail, deps, opts, events);
  const pending = detail.pendingApprovals ?? (await readApprovals(taskId, deps, opts, detail, events)).length;
  const run = detail.runs.at(-1);
  const identity = run?.modelIdentity;
  const modelSelection: ModelReadout | undefined = identity && (identity.requestedSelector || identity.requestedSource)
    ? { selector: identity.requestedSelector, source: identity.requestedSource ?? "unrecorded", shadowSuggestion: identity.shadowSuggestion }
    : undefined;
  return {
    taskId, modelSelection, state: detail.state, stage: verdict.stage, pendingApprovals: pending, lastEvent: events.at(-1) ?? null,
    verification: verdict.verification, verdict: verdict.verdict,
    runId: run?.id ?? null, usage: run?.usage ?? null, branch: detail.branch,
  };
}

function taskStatusText(status: Awaited<ReturnType<typeof readTaskStatus>>): string {
  const event = status.lastEvent;
  return [
    `Task ${status.taskId} · ${status.state} · stage ${stageText({ stage: status.stage ?? undefined })}`,
    `Pending approvals: ${status.pendingApprovals}`,
    `Last event: ${event ? eventLine({ ...event, runId: event.run_id }) : "none"}`,
    `Verdict: ${status.verdict?.label ?? "unavailable"}`,
    ...modelLines(status.modelSelection),
  ].join("\n");
}

export interface TaskIo {
  print(text: string): void;
  ask(prompt: string): Promise<string | null>;
  signal?: AbortSignal;
}

export type TaskObservation =
  | { kind: "detached"; taskId: string }
  | { kind: "finished"; taskId: string; result: Awaited<ReturnType<typeof readTaskStatus>> };

export function taskExitCode(outcome: { kind: "declined" } | TaskObservation): number {
  if (outcome.kind !== "finished") return 0;
  const { result } = outcome;
  return result.state === "COMPLETED" && (!result.verdict || result.verdict.label === "passed") ? 0 : 1;
}

export async function withTaskInput<T>(deps: TaskDeps, drive: (io: TaskIo) => Promise<T>): Promise<T> {
  const stop = new AbortController();
  const signal = deps.signal ? AbortSignal.any([stop.signal, deps.signal]) : stop.signal;
  const interrupt = () => stop.abort();
  const print = (text: string) => deps.out(redactSecrets(stripVTControlCharacters(text)));
  let input: ReturnType<typeof createInterface> | undefined;
  let lines: AsyncIterator<string> | undefined;
  const closeInput = () => input?.close();
  const ask = async (prompt: string) => {
    if (signal.aborted) return null;
    lines ??= (input = createInterface({ input: deps.input ?? process.stdin, terminal: false, crlfDelay: Infinity }))[Symbol.asyncIterator]();
    print(prompt);
    const line = await lines.next();
    return line.done ? null : line.value;
  };
  process.on("SIGINT", interrupt);
  signal.addEventListener("abort", closeInput, { once: true });
  try {
    return await drive({ print, ask, signal });
  } finally {
    closeInput();
    signal.removeEventListener("abort", closeInput);
    process.removeListener("SIGINT", interrupt);
  }
}

function resultText(result: Awaited<ReturnType<typeof readTaskStatus>>): string {
  const checks = result.verification?.checks.map(check => `${check.name} ${verificationCheckView(check).label}`).join(" · ");
  const count = (value: unknown) => typeof value === "number" ? value : "unknown";
  return [
    `Task ${result.taskId} · ${result.state}`,
    `Verdict: ${result.verdict?.label ?? "unavailable"}`,
    `Checks: ${checks || (result.verification ? "none" : "unavailable")}`,
    `Run: ${result.runId ?? "none"}`,
    `Tokens: ${count(result.usage?.inputTokens)} in / ${count(result.usage?.outputTokens)} out`,
    `Branch: ${result.branch ?? "none recorded"}`,
  ].join("\n");
}

function shellWord(word: string): string {
  return /^[\w./:@-]+$/.test(word) ? word : "'" + word.replaceAll("'", "'\\''") + "'";
}

function taskCommand(action: string, taskId: string, opts: TaskConnectOptions, requestId?: string): string {
  const words = ["aos", "task", action, taskId];
  if (requestId) words.push("--request", requestId);
  if (opts.api) words.push("--api", opts.api);
  if (opts.credential) words.push("--credential", opts.credential);
  return words.map(shellWord).join(" ");
}

/** Follow an existing task, including any approval still pending when the stream opens. */
export async function driveAttachedTask(taskId: string, deps: TaskDeps, opts: TaskConnectOptions, io: TaskIo): Promise<TaskObservation> {
  const { print, ask } = io;
  let detached = false;
  const prompted = new Set<string>();
  await followTask(taskId, false, { ...deps, signal: io.signal }, opts, print, async state => {
    if (state.stage?.rule !== "awaiting-approval") return state.stage?.value === "needs-you";
    const approvals = await readApprovals(taskId, deps, opts);
    for (const approval of approvals) {
      const { requestId } = approval;
      if (prompted.has(requestId)) continue;
      prompted.add(requestId);
      print(`Approval required · ${approvalText(approval)}`);
      print([taskCommand("approve", taskId, opts, requestId), taskCommand("deny", taskId, opts, requestId)].join("\n"));
      const answer = async (prompt: string) => (await ask(prompt))?.trim().toLowerCase();
      let choice = await answer("Approve [y], deny [n], or detach [d, default]?");
      while (choice && !["y", "n", "d"].includes(choice)) {
        choice = await answer("Enter y, n, or d.");
      }
      if (!choice || choice === "d" || io.signal?.aborted) {
        detached = true;
        print("Detached with the approval pending.");
        return true;
      }
      await answerApproval(deps.connect("commands.write", opts), taskId, requestId, choice === "y");
    }
    return false;
  });
  if (io.signal?.aborted && !detached) {
    detached = true;
    print("Detached. The run continues on the plane.");
  }

  if (detached) {
    print(`Reattach with ${taskCommand("attach", taskId, opts)}`);
    if (io.signal?.aborted) return { kind: "detached", taskId };
  }
  const result = await readTaskStatus(taskId, deps, opts);
  print(resultText(result));
  return detached ? { kind: "detached", taskId } : { kind: "finished", taskId, result };
}

/**
 * Subscribe before reading durable history on every connection. Reading while the stream is open
 * lets overlapping live frames queue up, including a new state or an approval. Drain the missed
 * rows first so a terminal state cannot end the follow before those rows have been printed.
 */
export async function followTask(
  taskId: string, asJson: boolean, deps: TaskDeps, opts: TaskConnectOptions, print: (t: string) => void,
  onState?: (state: NonNullable<TaskStreamPayload["state"]>) => Promise<boolean>,
): Promise<number> {
  const path = `/api/tasks/${encodeURIComponent(taskId)}/events`;
  const streamClient = deps.connect("events.stream", opts);
  const readClient = deps.connect("events.read", opts);
  const signal = deps.signal;
  const cursors = new Map<string, number>();
  const ahead = new Map<string, Set<number>>();
  let lastState: string | undefined;
  let retryDelay = 250;
  let connected = false;

  // Advance the resume cursor only over sequences already printed. A later live frame can
  // arrive before a gap is repaired (e.g. a durable event with no live publication).
  function unseen(runId: string, seq: number): boolean {
    let cursor = cursors.get(runId) ?? 0;
    let pending = ahead.get(runId);
    if (seq <= cursor || pending?.has(seq)) return false;
    if (seq === cursor + 1) {
      cursor = seq;
      while (pending?.delete(cursor + 1)) cursor++;
      cursors.set(runId, cursor);
      if (pending?.size === 0) ahead.delete(runId);
    } else {
      if (!pending) ahead.set(runId, pending = new Set());
      pending.add(seq);
    }
    return true;
  }

  try {
    while (!signal?.aborted) {
      let firstFrame = true;
      let retryHistory = false;
      let progressed = false;
      const outcome = await streamClient.stream(`${path}/stream`, async frame => {
        const snapshot = firstFrame;
        firstFrame = false;
        if (snapshot) {
          const query = connected ? `?${new URLSearchParams({ "since-seq": JSON.stringify(Object.fromEntries(cursors)) })}` : "";
          connected = true;
          let rows: TaskEvent[];
          try {
            rows = await readClient.request<TaskEvent[]>("GET", path + query, { signal });
          } catch (error) {
            if (signal?.aborted) return true;
            if (!retryableRead(error)) throw error;
            retryHistory = true;
            return true;
          }
          if (signal?.aborted) return true;
          for (const row of rows) {
            if (!unseen(row.run_id, row.seq)) continue;
            progressed = true;
            if (asJson) print(JSON.stringify(row));
            else print(eventLine({ ts: row.ts, runId: row.run_id, assistantId: row.assistant_id, type: row.type, summary: row.summary }));
          }
        }

        const { kind, event, state, notice } = frame as TaskStreamPayload;
        if (kind === "event" && event) {
          if (!unseen(event.runId, event.seq)) return false;
          progressed = true;
          if (asJson) print(JSON.stringify(frame));
          else print(eventLine({ ts: event.ts, runId: event.runId, type: event.type, summary: event.summary }));
        } else if (kind === "state" && state) {
          const stateKey = JSON.stringify(state);
          if (!snapshot || stateKey !== lastState) {
            progressed = true;
            if (asJson) print(JSON.stringify(frame));
            else print(`-- state ${state.state}${state.stage ? ` · stage ${state.stage.value} (${state.stage.rule})` : ""}`);
          }
          lastState = stateKey;
          if (state.stage?.value === "done" || (!state.stage && TERMINAL.has(state.state))) return true;
          if (await onState?.(state)) return true;
        } else if (asJson) print(JSON.stringify(frame));
        else if (kind === "notice" && notice) print(`-- ${notice.level}: ${notice.text}`);
        return false;
      }, signal);
      if (signal?.aborted || (outcome === "stopped" && !retryHistory)) return 0;
      if (progressed) retryDelay = 250;
      await delay(retryDelay, undefined, { signal });
      retryDelay = Math.min(retryDelay * 2, 5000);
    }
    return 0;
  } catch (error) {
    if (signal?.aborted) return 0;
    throw missingTask(error, taskId);
  }
}

/** The list's stage (task-stage v1). Planes before API 2.17 serve none on the detail, so the CLI reads the list. */
async function stageOf(taskId: string, deps: TaskDeps, opts: TaskConnectOptions): Promise<TaskSummary["stage"] | undefined> {
  const list = await deps.connect("tasks.read", opts).request<TaskSummary[]>("GET", "/api/tasks");
  return Array.isArray(list) ? list.find((t) => t.id === taskId)?.stage : undefined;
}

/** Last run → its verification, read where the web reads it (TaskDetail sessions, Inspector events). */
async function readVerdict(
  taskId: string, detail: TaskStatusDetail, deps: TaskDeps, opts: TaskConnectOptions, events?: readonly TaskEvent[],
): Promise<TaskVerdict> {
  const stage = detail.stage ?? await stageOf(taskId, deps, opts) ?? null;
  const last = detail.runs.at(-1);
  const base: TaskVerdict = { taskId, state: detail.state, stage, run: null, source: null, outcome: null, verification: null, verdict: null };
  if (!last) return base;
  const v: TaskVerdict = { ...base, run: { id: last.id, assistantId: last.assistant_id, state: last.state, endedAt: last.ended_at } };
  if (!last.ended_at) return v;
  let session: SessionDetail | undefined;
  try {
    session = await deps.connect("sessions.read", opts).request<SessionDetail>("GET", `/api/sessions/${encodeURIComponent(last.id)}`);
  } catch (e) {
    // 404: a legacy run, which is not a Harness session; its verification is an event.
    if (!(e instanceof PlaneError && e.status === 404)) throw e;
  }
  if (session) {
    v.source = "session";
    v.outcome = session.result?.outcome ?? null;
    v.verification = session.result?.verification ?? null;
    // The task read's evidence belongs to the task's latest Harness session; show it only for that run.
    if (detail.verification?.evidence && detail.verification.sessionId === last.id) v.evidence = detail.verification.evidence;
  } else {
    v.source = "event";
    const rows = events ?? await deps.connect("events.read", opts).request<TaskEvent[]>("GET", `/api/tasks/${encodeURIComponent(taskId)}/events`);
    v.verification = rows.filter((e) => e.run_id === last.id).map(verificationFromEvent).filter((x) => x !== null).at(-1) ?? null;
  }
  v.verdict = v.verification ? verificationVerdict(v.verification) : null;
  return v;
}

function parse(argv: string[]) {
  return parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      json: { type: "boolean" },
      to: { type: "string" },
      list: { type: "boolean" },
      follow: { type: "boolean", short: "f" },
      attention: { type: "boolean" },
      state: { type: "string" },
      stage: { type: "string" },
      deadline: { type: "string" },
      "approval-required": { type: "boolean" },
      assistant: { type: "string" },
      model: { type: "string" },
      "max-runtime": { type: "string" },
      digest: { type: "string" },
      request: { type: "string" },
      "idempotency-key": { type: "string" },
      repo: { type: "string" },
      "run-as": { type: "string" },
      recorded: { type: "boolean" },
      breakdown: { type: "boolean" },
      stop: { type: "boolean" },
      api: { type: "string" },
      credential: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
}
