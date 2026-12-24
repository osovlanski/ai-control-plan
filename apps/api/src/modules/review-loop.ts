/**
 * The review loop (API 2.52): review, fix, review again, on one approval of a person. It decides order and
 * when to stop, nothing else: the router still picks who runs, `ReviewService` still refuses what cannot be
 * reviewed or fixed, and the plane's verdict is the only thing that ends it as passed.
 *
 * No step is stored. Each pass reads where the chain of reviews and fixes stands and starts at most one
 * task, so a restart, a missed event or a second pass does the same thing once. A start that was refused for a
 * reason that passes by itself keeps its task, and later passes start that one.
 */
import { randomUUID } from "node:crypto";
import { isTerminal, REVIEW_LOOP_MAX_ROUNDS, type AssistantId, type CapabilityManifest, type ReviewLoop, type ReviewLoopStop, type TaskReview, type TaskStatus, type TaskStatusVerb } from "@agent-plane/core";
import type { Db } from "../db/index.js";
import { runUsage } from "./provenance.js";
import { ReviewError, type ReviewService } from "./reviews.js";
import { AdmissionBlocked, admitted, type TaskAdmission, type TaskTicket } from "./task-admission.js";
import type { TaskStore } from "./tasks.js";
import { WorkspaceError } from "./harness/workspace-authority.js";

/** Design: the whole task may use 2.5 times what the work alone did, so reviews and fixes get 1.5. */
const TOKENS_PER_WORK_TOKEN = 1.5;
/** A review of a tiny change still reads the repository, so a small task is not held to a tiny number. */
const TOKENS_MIN = 150_000;
/** Picks up what no event announces: an account that is free again, a workspace that reopened, a Cockpit that is back. */
const RETRY_MS = 60_000;
/** Someone else moved first. The next pass reads where that left the chain. */
const MOVED: ReadonlySet<string> = new Set(["review_running", "target_running", "fix_exists", "review_stale"]);

/** A step that stands still, as `task-status-v1` words it, and what a person can do about it. */
const STANDS_STILL: Partial<Record<TaskStatusVerb, (taskId: string) => string>> = {
  "waiting-approval": (id) => `; open ${id} to answer it`,
  "waiting-input": (id) => `; open ${id} to continue or cancel it`,
  limit: () => "", queued: () => "", scheduled: () => "", "waiting-dependency": () => "",
};

interface LoopRow { id: string; task_id: string; max_rounds: number; max_tokens: number | null; state: ReviewLoop["state"]; reason: ReviewLoopStop | null; detail: string | null; created_at: string; completed_at: string | null }
interface Started { assistantId: AssistantId; routingDecisionId: number }

export interface ReviewLoopDeps {
  db: Db;
  tasks: TaskStore;
  reviews: ReviewService;
  admission?: TaskAdmission;
  /** The plane checks finished work at its commit. Without that no review can pass, so a loop could only spend. */
  checksRun: boolean;
  assistants(): Array<{ id: string; manifest: CapabilityManifest | null }>;
  /**
   * Starts a created task, or says why not. `waitFor`: what stands in the way passes by itself, and the task is
   * still CREATED. After any other refusal nothing unstarted is left.
   */
  launch(taskId: string, created: Started, ticket: TaskTicket | undefined): Promise<{ ok: true } | { ok: false; error: string; waitFor?: string }>;
  /** Routes a created task again, to the assistant it was created for. Null when that one cannot run it now. */
  reroute(taskId: string, assistantId: AssistantId): Started | null;
  /** What a task is doing now, in the plane's words. */
  status(taskId: string): TaskStatus | undefined;
  now(): Date;
  log?: { warn(obj: object, msg: string): void };
}

class LoopEnded extends Error {}

export class ReviewLoops {
  private queue: Promise<void> = Promise.resolve();
  private timer: NodeJS.Timeout | undefined;
  private closed = false;

  constructor(private readonly d: ReviewLoopDeps) {}

  /** One approval. The task may still be running: the first review waits for it. */
  create(taskId: string, input: { maxRounds?: unknown; maxTokens?: unknown }, ticket?: TaskTicket): ReviewLoop {
    const { db } = this.d;
    const { maxRounds = REVIEW_LOOP_MAX_ROUNDS, maxTokens = null } = input;
    if (!Number.isInteger(maxRounds) || (maxRounds as number) < 1 || (maxRounds as number) > REVIEW_LOOP_MAX_ROUNDS) {
      throw new ReviewError(400, "invalid_input", `maxRounds must be 1 to ${REVIEW_LOOP_MAX_ROUNDS}`);
    }
    if (maxTokens !== null && (!Number.isSafeInteger(maxTokens) || (maxTokens as number) < 1)) throw new ReviewError(400, "invalid_input", "maxTokens must be a positive integer");
    const id = `loop_${randomUUID()}`;
    admitted(db, this.d.admission, ticket, () => {
      this.d.reviews.refuseLoop(taskId);
      if (!this.d.checksRun) throw new ReviewError(409, "no_plane_checks", "this plane runs no checks on finished work (execution.harnessModes.single is off), so no review can pass; ask for one review at a time");
      taskId = this.d.reviews.chainOf(taskId).at(-1)!; // one chain has one loop, wherever in it the person asked
      const live = this.newest(taskId);
      if (live?.state === "running") throw new ReviewError(409, "loop_running", "a review loop is already running on this work", { loopId: live.id });
      if (this.tipReview(taskId, new Set())?.verdict.status === "pass") throw new ReviewError(409, "already_passed", "the newest review of this commit passed");
      db.prepare("INSERT INTO review_loops (id, task_id, max_rounds, max_tokens, created_at) VALUES (?, ?, ?, ?, ?)").run(id, taskId, maxRounds, maxTokens, this.d.now().toISOString());
    });
    this.wake();
    return this.project(this.row(id));
  }

  /** The task that runs now ends by itself; the loop starts nothing after it. */
  stop(taskId: string): ReviewLoop | undefined {
    const live = this.newest(taskId);
    if (live?.state !== "running") return undefined;
    this.finish(live.id, "stopped", "person");
    const unstarted = this.unstarted(this.own(live.id));
    if (unstarted) this.d.tasks.transition(unstarted, "CANCELLED"); // nothing else would ever start or end it
    return this.project(this.row(live.id));
  }

  /** The newest loop over this task's chain of fixes. */
  read(taskId: string): ReviewLoop | null {
    const row = this.newest(taskId);
    return row ? this.project(row) : null;
  }

  onTerminal(): void { this.wake(); }

  /** Boot: a review or fix whose start never took effect is not a step the loop took, so the loop takes it again. */
  forget(taskId: string): void { this.d.db.prepare("DELETE FROM review_loop_tasks WHERE task_id = ?").run(taskId); }

  /** Boot, once everything is reconciled. */
  start(): void {
    clearInterval(this.timer);
    this.timer = setInterval(() => this.wake(), RETRY_MS);
    this.timer.unref();
    this.wake();
  }

  /** Shutdown: finish the step in flight and take no other. */
  async close(): Promise<void> {
    this.closed = true;
    clearInterval(this.timer);
    await this.queue;
  }

  /** Resolves when no pass is waiting (tests). */
  idle(): Promise<void> { return this.queue; }

  private wake(): void {
    if (this.closed || !this.live().length) return;
    this.queue = this.queue.then(async () => {
      await this.d.reviews.idle(); // a review that just ended has its verdict first
      for (const { id } of this.live()) {
        if (this.closed) return;
        const step = () => this.step(this.row(id));
        await (this.d.admission ? this.d.admission.track("review loop", step) : step());
      }
    }).catch((err: unknown) => this.d.log?.warn({ err: err instanceof Error ? err.message : String(err) }, "review loop pass failed; the next one retries it"));
  }

  private async step(loop: LoopRow): Promise<void> {
    if (loop.state !== "running") return;
    const ticket = this.d.admission?.capture();
    if (this.d.admission && !ticket) return this.waiting(loop, "the workspace is closed");
    let own = this.own(loop.id);
    const kept = this.unstarted(own);
    if (kept) {
      const again = this.current(kept) ? this.again(kept, ticket) : null;
      if (again) return this.launch(loop, kept, again, ticket);
      // Its commit moved, or its agent cannot run it now. The step is not taken, so it is decided afresh below.
      this.forget(kept);
      this.d.tasks.transition(kept, "CANCELLED");
      await this.d.reviews.idle();
      own = this.own(loop.id);
    }
    const tip = this.tip(loop.task_id, own);
    const { state } = this.d.tasks.get(tip)!;
    if (!isTerminal(state)) return this.waiting(loop, null);
    if (state !== "COMPLETED") return this.finish(loop.id, "stopped", "work_failed", `${tip} ended ${state}`);

    const rounds = [...own.values()].filter((k) => k === "review").length;
    const last = this.d.reviews.read(tip)!.reviews[0];
    if (last?.state === "running") return this.waiting(loop, null);
    const mine = !!last && own.has(last.reviewTaskId) && last.freshness === "current";
    if (mine && last.verdict.status !== "changes_requested") {
      if (last.verdict.status === "pass") return this.finish(loop.id, "passed");
      return this.finish(loop.id, "stopped", last.verdict.status === "incomplete" ? "incomplete" : "review_unusable", last.verdict.reasons.join("; "));
    }
    if (rounds >= loop.max_rounds) return this.finish(loop.id, "stopped", "max_rounds");
    const toFix = last?.freshness === "current" && last.verdict.status === "changes_requested" ? last : undefined;
    if (toFix && mine && this.noProgress(tip, toFix)) return this.finish(loop.id, "stopped", "no_progress");
    const { used, limit } = this.tokens(loop, own);
    if (used !== null && limit !== null && used >= limit) return this.finish(loop.id, "stopped", "budget", `${used} of ${limit} tokens used`);

    const commit = (kind: "review" | "fix") => <T>(work: () => T): T => admitted(this.d.db, this.d.admission, ticket, () => {
      if (this.row(loop.id).state !== "running") throw new LoopEnded();
      const made = work() as T & { reviewTaskId?: string; fixTaskId?: string };
      this.d.db.prepare("INSERT INTO review_loop_tasks (loop_id, task_id, kind) VALUES (?, ?, ?)").run(loop.id, made.reviewTaskId ?? made.fixTaskId, kind);
      return made;
    });
    try {
      const created = toFix ? this.d.reviews.createFix(tip, toFix.id, {}, commit("fix"), ticket) : await this.d.reviews.create(tip, {}, commit("review"), ticket);
      this.waiting(loop, null);
      await this.launch(loop, "fixTaskId" in created ? created.fixTaskId : created.reviewTaskId, created, ticket);
    } catch (err) {
      if (err instanceof LoopEnded || err instanceof AdmissionBlocked || (err instanceof ReviewError && MOVED.has(err.reason))) return;
      if (err instanceof ReviewError && mayFreeUp(err)) return this.waiting(loop, err.message);
      this.finish(loop.id, "stopped", "refused", err instanceof ReviewError || err instanceof WorkspaceError ? err.message : "the plane could not prepare the next step");
      if (!(err instanceof ReviewError)) this.d.log?.warn({ loopId: loop.id, err: err instanceof Error ? err.message : String(err) }, "review loop stopped on an error");
    }
  }

  private async launch(loop: LoopRow, taskId: string, created: Started, ticket: TaskTicket | undefined): Promise<void> {
    const started = await this.d.launch(taskId, created, ticket);
    if (started.ok) return this.waiting(loop, null);
    if (started.waitFor !== undefined) return this.waiting(loop, started.waitFor);
    this.finish(loop.id, "stopped", "refused", started.error);
  }

  /** The step this loop created and could not start yet. */
  private unstarted(own: ReadonlyMap<string, unknown>): string | undefined {
    const last = [...own.keys()].at(-1);
    return last !== undefined && this.d.tasks.get(last)?.state === "CREATED" ? last : undefined;
  }

  /** Whether the review that is waiting to start, or that the waiting fix answers, is still about the newest commit. */
  private current(taskId: string): boolean {
    const row = this.d.db.prepare(`SELECT id, target_task_id AS target FROM task_reviews
      WHERE review_task_id = @id OR id = (SELECT review_id FROM task_review_fixes WHERE fix_task_id = @id)`).get({ id: taskId }) as { id: string; target: string };
    return this.d.reviews.read(row.target)!.reviews.find((r) => r.id === row.id)?.freshness === "current";
  }

  /** The kept step's route, made again: quota, policy and settings may have changed while it waited. */
  private again(taskId: string, ticket: TaskTicket | undefined): Started | null {
    const { chosen } = JSON.parse(this.d.db.prepare("SELECT explanation FROM routing_decisions WHERE task_id = ? ORDER BY id DESC LIMIT 1").pluck().get(taskId) as string) as { chosen: AssistantId };
    return admitted(this.d.db, this.d.admission, ticket, () => this.d.reroute(taskId, chosen));
  }

  /** What the step in flight stands still for, or null when it moves. */
  private standsStill(loop: LoopRow, own: ReadonlyMap<string, unknown>): string | null {
    const tip = this.tip(loop.task_id, own);
    const id = isTerminal(this.d.tasks.get(tip)!.state) ? this.d.reviews.read(tip)!.reviews.find((r) => r.state === "running")?.reviewTaskId : tip;
    const state = id === undefined ? undefined : this.d.tasks.get(id)!.state;
    if (id === undefined || state === undefined || state === "CREATED" || isTerminal(state)) return null;
    const now = this.d.status(id);
    const next = now && STANDS_STILL[now.verb];
    return next ? `${id}: ${now.text}${next(id)}` : null;
  }

  /** Where the work stands: the last fix in the chain. One that failed counts only when this loop asked for it. */
  private tip(taskId: string, own: ReadonlyMap<string, unknown> | ReadonlySet<string>): string {
    for (;;) {
      const fix = this.d.reviews.read(taskId)!.reviews.find((r) => r.fix)?.fix;
      if (!fix || ((fix.state === "FAILED" || fix.state === "CANCELLED") && !own.has(fix.taskId))) return taskId;
      taskId = fix.taskId;
    }
  }

  private tipReview(taskId: string, own: ReadonlySet<string>): TaskReview | undefined {
    const last = this.d.reviews.read(this.tip(taskId, own))!.reviews[0];
    return last?.freshness === "current" ? last : undefined;
  }

  /** The fix left as many blocking findings as it was given, so another round is not likely to help. */
  private noProgress(tip: string, now: TaskReview): boolean {
    const from = this.d.reviews.read(tip)!.fixOf;
    const before = from && this.d.reviews.read(from.taskId)!.reviews.find((r) => r.round === from.round);
    const blocking = (r: TaskReview) => r.report?.findings.filter((f) => f.severity === "blocking").length ?? 0;
    return !!before && blocking(before) > 0 && blocking(now) >= blocking(before);
  }

  /** Tokens as the adapters reported them, cache reads left out. Null when a run that ended did not report: unknown is not zero. */
  private tokens(loop: LoopRow, own = this.own(loop.id)): { used: number | null; limit: number | null } {
    const mode = new Map(this.d.assistants().map((a) => [a.id, a.manifest?.harness?.usageAccounting ?? "none"]));
    const runs = this.d.db.prepare("SELECT id, assistant_id, ended_at FROM runs WHERE task_id = ?");
    const reports = this.d.db.prepare("SELECT payload FROM events WHERE run_id = ? AND type = 'usage.updated'").pluck();
    const sum = (ids: readonly string[]): number | null => {
      let total = 0;
      for (const id of ids) {
        const over = isTerminal(this.d.tasks.get(id)!.state); // a crash can leave a run of a finished task without an end
        for (const run of runs.all(id) as Array<{ id: string; assistant_id: string; ended_at: string | null }>) {
          const u = runUsage(reports.all(run.id) as Array<string | null>, mode.get(run.assistant_id) ?? "none");
          if (!u && (over || run.ended_at)) return null;
          total += (u?.inputTokens ?? 0) + (u?.outputTokens ?? 0);
        }
      }
      return total;
    };
    const used = sum([...own.keys()]);
    if (loop.max_tokens !== null) return { used, limit: loop.max_tokens };
    const work = isTerminal(this.d.tasks.get(loop.task_id)!.state) ? sum(this.d.reviews.workOf(loop.task_id)) : null;
    return { used, limit: work === null ? null : Math.max(TOKENS_MIN, Math.ceil(work * TOKENS_PER_WORK_TOKEN)) };
  }

  private own(loopId: string): Map<string, "review" | "fix"> {
    return new Map((this.d.db.prepare("SELECT task_id, kind FROM review_loop_tasks WHERE loop_id = ? ORDER BY rowid").all(loopId) as Array<{ task_id: string; kind: "review" | "fix" }>).map((r) => [r.task_id, r.kind]));
  }

  private live(): Array<{ id: string }> { return this.d.db.prepare("SELECT id FROM review_loops WHERE state = 'running' ORDER BY rowid").all() as Array<{ id: string }>; }
  private row(id: string): LoopRow { return this.d.db.prepare("SELECT * FROM review_loops WHERE id = ?").get(id) as LoopRow; }
  private newest(taskId: string): LoopRow | undefined {
    const chain = this.d.reviews.chainOf(taskId);
    return this.d.db.prepare("SELECT * FROM review_loops WHERE task_id IN (SELECT value FROM json_each(?)) ORDER BY rowid DESC LIMIT 1").get(JSON.stringify(chain)) as LoopRow | undefined;
  }

  private waiting(loop: LoopRow, detail: string | null): void {
    if (loop.detail !== detail) this.d.db.prepare("UPDATE review_loops SET detail = ? WHERE id = ? AND state = 'running'").run(detail, loop.id);
  }
  private finish(id: string, state: "passed" | "stopped", reason: ReviewLoopStop | null = null, detail: string | null = null): void {
    this.d.db.prepare("UPDATE review_loops SET state = ?, reason = ?, detail = ?, completed_at = ? WHERE id = ? AND state = 'running'").run(state, reason, detail, this.d.now().toISOString(), id);
  }

  private project(r: LoopRow): ReviewLoop {
    const own = this.own(r.id);
    return {
      id: r.id, taskId: r.task_id, tipTaskId: this.tip(r.task_id, own), state: r.state, reason: r.reason,
      detail: (r.state === "running" ? this.standsStill(r, own) : null) ?? r.detail,
      rounds: [...own.values()].filter((k) => k === "review").length, maxRounds: r.max_rounds, tokens: this.tokens(r, own),
      createdAt: r.created_at, completedAt: r.completed_at,
    };
  }
}

/** Some assistant may do this step and only its quota stands in the way, so the loop waits for it. */
function mayFreeUp(err: ReviewError): boolean {
  if (err.reason !== "no_independent_reviewer" && err.reason !== "fixer_not_eligible") return false;
  const candidates = (err.extra.candidates ?? []) as Array<{ filterFailures: string[] }>;
  return candidates.some((c) => c.filterFailures.length > 0 && c.filterFailures.every((f) => /^(cooldown: |quota )/.test(f)));
}
