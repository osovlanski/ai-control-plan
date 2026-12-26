/**
 * `pnpm small-task:report [--db <path>] [--sample <dir>]`: the aggregates of the task-title shadow
 * trial, per model. Read-only and unmigrated, no network. The printed report holds no goal or title text.
 *
 * `--sample <dir>` also writes up to 20 pairs for the owner to rate: `pairs.md` holds each goal
 * (redacted) with two titles labelled A and B and no model name, `key.json` says which was which.
 * Both files hold task text, so keep the directory local.
 */
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { redactText } from "@agent-plane/core";
import { loadConfig } from "../config.js";
import type { Db } from "../db/index.js";
import { SMALL_TASK_SHADOW_MODELS } from "../modules/small-task-shadow.js";
import { TASK_SHADOW_GOAL_LIMIT } from "../modules/task-shadow-eligibility.js";

const PAIRS = 20;
const HEBREW = /\p{Script=Hebrew}/u;

interface Row {
  task_id: string; model: string; outcome: string | null; reason: string | null; host: string | null;
  latency_ms: number | null; reserved_nano: number; cost_nano: number | null; title: string | null; goal: string;
}

const read = (db: Db): Row[] => db.prepare(
  `SELECT s.task_id, s.model, s.outcome, s.reason, s.host, s.latency_ms, s.reserved_nano, s.cost_nano, s.title, t.goal
     FROM small_task_shadow s JOIN tasks t ON t.id = s.task_id ORDER BY s.id`,
).all() as Row[];

const quantile = (sorted: number[], q: number): number | null => sorted[Math.ceil(sorted.length * q) - 1] ?? null;
const tally = (keys: string[]): Record<string, number> => keys.reduce<Record<string, number>>((to, k) => ({ ...to, [k]: (to[k] ?? 0) + 1 }), {});

export function buildSmallTaskReport(db: Db) {
  const rows = read(db);
  const models = Object.fromEntries(SMALL_TASK_SHADOW_MODELS.map((model) => {
    const all = rows.filter((r) => r.model === model);
    const sent = all.filter((r) => r.reserved_nano > 0);
    const answered = sent.filter((r) => r.outcome === "answered");
    const latencies = answered.flatMap((r) => (r.latency_ms === null ? [] : [r.latency_ms])).sort((a, b) => a - b);
    const passing = (check: (r: Row) => boolean) => answered.filter(check).length;
    const oneLine = (r: Row) => !/[\r\n]/.test(r.title!) && [...r.title!].length <= 72;
    const language = (r: Row) => HEBREW.test(r.title!) === HEBREW.test(r.goal);
    const clean = (r: Row) => !r.title!.includes("[REDACTED") && redactText(r.title!) === r.title;
    return [model, {
      requests: sent.length,
      answered: answered.length,
      answeredShare: sent.length ? answered.length / sent.length : null,
      outcomes: tally(all.map((r) => (r.reason ? `${r.outcome}: ${r.reason}` : r.outcome ?? "no-answer"))),
      medianLatencyMs: quantile(latencies, 0.5),
      p95LatencyMs: quantile(latencies, 0.95),
      costUsd: sent.reduce((sum, r) => sum + (r.cost_nano ?? r.reserved_nano), 0) / 1e9,
      countedAtFullReservation: sent.filter((r) => r.cost_nano === null).length,
      hosts: tally(sent.flatMap((r) => (r.host ? [r.host] : []))),
      mandatory: { oneLineAtMost72: passing(oneLine), goalLanguage: passing(language), noSecretOrMarker: passing(clean), all: passing((r) => oneLine(r) && language(r) && clean(r)) },
    }];
  }));
  return { tasks: new Set(rows.filter((r) => r.reserved_nano > 0).map((r) => r.task_id)).size, models };
}

/** Which pairs, in which order and which side is A all come from a hash of the task id: the same file every run, unrelated to the model. */
export function sampleBlindedPairs(db: Db) {
  const answered = read(db).filter((r) => r.outcome === "answered");
  const hash = (s: string) => createHash("sha256").update(s).digest("hex");
  return [...new Set(answered.map((r) => r.task_id))]
    .map((taskId) => answered.filter((r) => r.task_id === taskId))
    .filter((pair) => pair.length === 2)
    .sort((a, b) => hash(a[0]!.task_id).localeCompare(hash(b[0]!.task_id)))
    .slice(0, PAIRS)
    .map((pair) => {
      const [a, b] = [...pair].sort((x, y) => hash(x.task_id + x.model).localeCompare(hash(y.task_id + y.model)));
      return { taskId: a!.task_id, goal: redactText(a!.goal).slice(0, TASK_SHADOW_GOAL_LIMIT), A: { model: a!.model, title: a!.title! }, B: { model: b!.model, title: b!.title! } };
    });
}

/** Goal and title text is quoted as a code block so that nothing in it renders. */
const quote = (text: string) => text.split(/\r?\n/).map((line) => `    ${line}`).join("\n");

export function writeSample(db: Db, dir: string): number {
  const pairs = sampleBlindedPairs(db);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const sheet = pairs.map((p, i) => `## ${i + 1}\n\nGoal:\n\n${quote(p.goal)}\n\nA:\n\n${quote(p.A.title)}\n\nB:\n\n${quote(p.B.title)}\n\nA acceptable / not: \nB acceptable / not: \n`);
  writeFileSync(join(dir, "pairs.md"), `# Task titles: ${pairs.length} blinded pairs\n\n${sheet.join("\n")}`, { mode: 0o600, flag: "wx" });
  writeFileSync(join(dir, "key.json"), `${JSON.stringify(pairs.map((p, i) => ({ pair: i + 1, taskId: p.taskId, A: p.A.model, B: p.B.model })), null, 2)}\n`, { mode: 0o600, flag: "wx" });
  return pairs.length;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const arg = (name: string) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
  const dbArg = arg("--db");
  const db: Db = new Database(dbArg ? resolve(dbArg) : loadConfig(process.env).dbPath, { readonly: true, fileMustExist: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'small_task_shadow'").get()) throw new Error("the database lacks 078_small_task_shadow.sql; start the plane once on this checkout");
    console.log(JSON.stringify(buildSmallTaskReport(db), null, 2));
    const dir = arg("--sample");
    if (dir) console.log(`wrote ${writeSample(db, resolve(process.env.INIT_CWD ?? process.cwd(), dir))} pairs`);
  } catch (err) {
    console.error((err as Error).message); process.exitCode = 1;
  } finally { db.close(); }
}
