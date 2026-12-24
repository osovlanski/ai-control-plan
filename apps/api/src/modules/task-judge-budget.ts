/** The hard daily cap of the Jev task-classifier site (jev-task-shadow.ts), kept in `task_judge_spend` so a restart does not reset it. */
import type { Db } from "../db/index.js";

/** The approved ceiling. Config may lower it, never raise it. */
export const MAX_TASK_JUDGE_DAILY_USD = 0.5;
/** Jev's list price, $0.042 per million input tokens and free output (checked 2026-12-23), as nano-dollars per token. */
export const JEV_NANO_PER_INPUT_TOKEN = 42;
/** A token is at least one byte, so bytes bound our tokens. Doubled for whatever the vendor adds around them. */
export const RESERVE_FACTOR = 2;
const DAY_MS = 86_400_000;
const FAILURE_STREAK = 3;
const FAILURE_PAUSE_MS = 3_600_000;

export type TaskJudgeRefusal = "daily-cap" | "price-bound-broken" | "failure-pause" | "already-asked";

/** Reserves the most this request can cost, or says why it may not be sent. The check and the write are one transaction. */
export function reserveTaskJudge(db: Db, input: { taskId: string; reserveNano: number; capNano: number; now: Date }): TaskJudgeRefusal | undefined {
  return db.transaction((): TaskJudgeRefusal | undefined => {
    if (db.prepare("SELECT 1 FROM task_judge_spend WHERE task_id = ?").get(input.taskId)) return "already-asked";
    const since = new Date(input.now.getTime() - DAY_MS).toISOString();
    const day = db
      .prepare("SELECT COALESCE(SUM(COALESCE(cost_nano, reserved_nano)), 0) AS spent, COALESCE(MAX(cost_nano > reserved_nano), 0) AS broken FROM task_judge_spend WHERE sent_at > ?")
      .get(since) as { spent: number; broken: number };
    if (day.broken) return "price-bound-broken";
    if (day.spent + input.reserveNano > input.capNano) return "daily-cap";
    const last = db.prepare("SELECT sent_at, outcome FROM task_judge_spend ORDER BY id DESC LIMIT ?").all(FAILURE_STREAK) as Array<{ sent_at: string; outcome: string | null }>;
    if (last.length === FAILURE_STREAK && last.every((r) => r.outcome === "failed") && Date.parse(last[0]!.sent_at) > input.now.getTime() - FAILURE_PAUSE_MS) return "failure-pause";
    db.prepare("INSERT INTO task_judge_spend (task_id, sent_at, reserved_nano) VALUES (?, ?, ?)").run(input.taskId, input.now.toISOString(), input.reserveNano);
    return undefined;
  }).immediate();
}
