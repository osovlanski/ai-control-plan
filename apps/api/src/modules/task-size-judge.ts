/**
 * The size of a task by its meaning (`decisions.sites.task-classifier.mode: applied`, off by default).
 *
 * The word lists of `task-size.ts` let one word decide: "why" or "do not modify" kept a trivial question off the
 * lighter model, and a hard question without the right word went to it. On the 60 labelled requests of `eval/task-size`
 * the words were right 25 times and Jev 55 (2026-12-31; the mapping of its levels was set on the same 60).
 *
 * It asks the shadow's own questions (`jev-task-shadow.ts`), with the same redaction, price and daily cap, but before the
 * first routing and with a short limit. The answer is kept by request, not by task: a preview and the mission it becomes
 * read the same one, and the same request is never paid for twice. No key, no answer, no money left, a text too long to
 * send whole: the words decide, as before. It moves the model and the effort only; risk, approvals and gates never read it.
 */
import { createHash } from "node:crypto";
import { MAX_DECISION_STATE_CHARS, redactText, type DecisionAnswer, type JudgedLevel, type SizedIntent } from "@agent-plane/core";
import type { ResolvedConfig } from "../config.js";
import type { Db } from "../db/index.js";
import { brokeredSecret } from "./decision.js";
import { NOT_A_BARE_KEY, TYPESAFE_ROUTES, parseJevNoul, parseJevScore } from "./decision-typesafe.js";
import { costNano, TASK_JUDGE_MODEL, WIRE_QUESTIONS, type JevTaskShadowOptions } from "./jev-task-shadow.js";
import { JEV_NANO_PER_INPUT_TOKEN, MAX_TASK_JUDGE_DAILY_USD, RESERVE_FACTOR, reserveSizeQuestion } from "./task-judge-budget.js";

/** A person waits for this. The slowest of the 60 measured answers took 646 ms. */
const TIMEOUT_MS = 1_500;
const LEVELS: readonly JudgedLevel[] = ["trivial", "small", "moderate", "large", "architectural"];
/** From here the judge's `high_stakes` is a yes. Only a clear no lets a task be small. */
const HIGH_STAKES = 0.5;

const questionOf = (text: string) => createHash("sha256").update(JSON.stringify([TASK_JUDGE_MODEL, WIRE_QUESTIONS, text])).digest("hex");

/** The intent with the judge's stored answer about its goal, when the operator lets it decide and there is one. */
export function withJudgedSize<T extends SizedIntent>(deps: { db: Db; config: Pick<ResolvedConfig, "decisions"> }, intent: T, followUp: boolean): T {
  if (deps.config.decisions?.sites["task-classifier"].mode !== "applied") return intent;
  const row = deps.db.prepare("SELECT level, high_stakes AS highStakes FROM task_size_answers WHERE question_sha256 = ? AND level IS NOT NULL ORDER BY id DESC LIMIT 1")
    .get(questionOf(redactText(intent.goal))) as { level: JudgedLevel; highStakes: number | null } | undefined;
  if (!row) return intent;
  return { ...intent, judged: {
    level: row.level,
    ...(row.highStakes === null ? {} : { highStakes: row.highStakes >= HIGH_STAKES }),
    ...(followUp || (intent.constraints ?? []).length > 0 ? { partial: true as const } : {}),
  } };
}

export function createTaskSizeJudge(opts: JevTaskShadowOptions) {
  const { db, log } = opts;
  const now = opts.now ?? (() => new Date());
  const capNano = Math.floor(Math.min(opts.dailyCapUsd, MAX_TASK_JUDGE_DAILY_USD) * 1e9);
  const shutdown = new AbortController();
  /** One request at a time per question: a second caller waits for the first one's answer. */
  const asking = new Map<string, Promise<void>>();

  async function send(question: string, text: string, apiKey: string): Promise<void> {
    const body = JSON.stringify({ state: { goal: text }, model: TASK_JUDGE_MODEL, questions: WIRE_QUESTIONS });
    const id = reserveSizeQuestion(db, { question, capNano, now: now(), reserveNano: Buffer.byteLength(body) * JEV_NANO_PER_INPUT_TOKEN * RESERVE_FACTOR });
    if (typeof id === "string") {
      if (id !== "already-asked") log.info({ event: "task_size_judge", outcome: "skipped", reason: id });
      return;
    }
    const started = performance.now();
    let level: DecisionAnswer | undefined;
    let stakes: DecisionAnswer | undefined;
    let cost: number | undefined;
    let reason: string | undefined; // a fixed word or a status; never a vendor message
    try {
      const res = await (opts.fetch ?? globalThis.fetch)(`${TYPESAFE_ROUTES[opts.route ?? "direct"]}/v1/systemone`, {
        method: "POST", redirect: "error", headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" }, body,
        signal: AbortSignal.any([shutdown.signal, AbortSignal.timeout(TIMEOUT_MS)]),
      });
      const payload = (await res.json()) as { answers?: Record<string, unknown>; usage?: Parameters<typeof costNano>[0] } | undefined;
      cost = costNano(payload?.usage);
      if (!res.ok) reason = `http-${res.status}`;
      else {
        try { level = parseJevScore(payload?.answers?.complexity, LEVELS, "complexity"); } catch { reason = "unanswered"; }
        try { stakes = parseJevNoul(payload?.answers?.high_stakes, "high_stakes"); } catch { /* absent holds a small task back */ }
      }
    } catch (err) {
      reason = shutdown.signal.aborted ? "shutdown" : err instanceof Error && err.name === "TimeoutError" ? "timeout" : "transport";
    }
    if (!db.open) return; // the reservation stands
    db.prepare("UPDATE task_size_answers SET outcome = ?, cost_nano = ?, level = ?, high_stakes = ? WHERE id = ?")
      .run(level ? "answered" : "failed", cost ?? null, level?.value ?? null, level && stakes ? stakes.value : null, id);
    log.info({ event: "task_size_judge", outcome: level ? "answered" : "failed", latencyMs: Math.round(performance.now() - started), ...(reason ? { reason } : {}) });
  }

  return {
    /** Asks about this goal once and keeps the answer. Never throws: without an answer the words decide. */
    async ask(goal: string): Promise<void> {
      const text = redactText(goal);
      if (shutdown.signal.aborted || text.trim() === "" || text.length > MAX_DECISION_STATE_CHARS) return;
      const question = questionOf(text);
      const running = asking.get(question);
      if (running) return running;
      const run = (async () => {
        try {
          const apiKey = brokeredSecret(opts.keyRef);
          if (!apiKey || NOT_A_BARE_KEY.test(apiKey) || text.includes(apiKey)) return log.info({ event: "task_size_judge", outcome: "skipped", reason: "no-usable-key" });
          await send(question, text, apiKey);
        } catch (err) {
          log.warn({ event: "task_size_judge", outcome: "error", error: err instanceof Error ? err.name : "unknown" });
        }
      })();
      asking.set(question, run);
      try { await run; } finally { asking.delete(question); }
    },
    close() { shutdown.abort(); },
  };
}
