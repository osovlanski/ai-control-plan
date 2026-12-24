/**
 * `pnpm jev:task-report [--db <path>]`: what the Jev task-classifier shadow answered and what it cost.
 * Read-only and unmigrated, no network, no goal text in the output. It counts; it does
 * not say who is right: the rules have no answer for `complexity` or `long_horizon`, and nobody labelled the tasks.
 */
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import type { DecisionAnswer } from "@agent-plane/core";
import { loadConfig } from "../config.js";
import type { Db } from "../db/index.js";

type Answers = Record<string, DecisionAnswer | undefined>;

export function buildJevTaskReport(db: Db, now: Date) {
  const usd = (nano: number) => nano / 1e9;
  const spend = db.prepare(
    `SELECT COUNT(*) AS requests, COALESCE(SUM(COALESCE(cost_nano, reserved_nano)), 0) AS total, COALESCE(SUM(cost_nano IS NULL), 0) AS unpriced,
            COALESCE(SUM(CASE WHEN sent_at > ? THEN COALESCE(cost_nano, reserved_nano) END), 0) AS day FROM task_judge_spend`,
  ).get(new Date(now.getTime() - 86_400_000).toISOString()) as { requests: number; total: number; unpriced: number; day: number };
  const rows = db.prepare(
    `SELECT j.answers_json AS jev, j.model_reported AS model, j.degraded_reason AS degraded, j.latency_ms AS latency, t.goal,
            (SELECT r.answers_json FROM decision_records r WHERE r.task_id = j.task_id AND r.site = j.site AND r.provider = 'rules' ORDER BY r.id LIMIT 1) AS rules
       FROM decision_records j JOIN tasks t ON t.id = j.task_id WHERE j.site = 'task-classifier' AND j.provider = 'typesafe' ORDER BY j.id`,
  ).all() as Array<{ jev: string; model: string | null; degraded: string | null; latency: number; goal: string; rules: string | null }>;
  const complexity: Record<string, number> = {}; const degraded: Record<string, number> = {}; const models: Record<string, number> = {};
  const highStakes = { both: 0, onlyJev: 0, onlyRules: 0, neither: 0 };
  const add = (to: Record<string, number>, key: string) => { to[key] = (to[key] ?? 0) + 1; };
  for (const r of rows) {
    const jev = JSON.parse(r.jev) as Answers; const rules = JSON.parse(r.rules ?? "{}") as Answers;
    if (jev.complexity) add(complexity, String(jev.complexity.value));
    if (r.degraded) add(degraded, r.degraded);
    if (r.model) add(models, r.model);
    if (jev.high_stakes) {
      const yes = Number(jev.high_stakes.value) >= 0.5;
      highStakes[yes ? (rules.high_stakes ? "both" : "onlyJev") : rules.high_stakes ? "onlyRules" : "neither"] += 1;
    }
  }
  const latencies = rows.map((r) => r.latency).sort((a, b) => a - b);
  return {
    spend: { requests: spend.requests, totalUsd: usd(spend.total), last24hUsd: usd(spend.day), countedAtFullReservation: spend.unpriced },
    answers: { rows: rows.length, hebrewGoals: rows.filter((r) => /\p{Script=Hebrew}/u.test(r.goal)).length, complexity, highStakesAtHalf: highStakes, degraded, models, p95LatencyMs: latencies[Math.ceil(latencies.length * 0.95) - 1] ?? null },
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const i = process.argv.indexOf("--db");
  const db: Db = new Database(i > 0 ? resolve(process.argv[i + 1]!) : loadConfig(process.env).dbPath, { readonly: true, fileMustExist: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'task_judge_spend'").get()) throw new Error("the database lacks 072_task_judge_spend.sql; start the plane once on this checkout");
    console.log(JSON.stringify(buildJevTaskReport(db, new Date()), null, 2));
  } catch (err) {
    console.error((err as Error).message); process.exitCode = 1;
  } finally { db.close(); }
}
