/**
 * Hides secrets in rows that were saved before the redaction rules knew their format (finding F1 of
 * docs/project-memory-log.md, 2026-12-25). Each value goes through the same rules a new row goes
 * through today, so a cleaned row reads as if it had been written now.
 *
 * What it never does: print or return a value, a piece of one, or the id of a row that holds one.
 * What it leaves alone, and counts:
 * - rows of a mission that has not ended (`inUse`): the plane may still run from them;
 * - every column that is not in `COLUMNS` (`left`): keys, settings, and the tables whose triggers
 *   forbid a change (specs, ledgers, finished reviews).
 */
import { basename, dirname, join } from "node:path";
import { existsSync, readdirSync } from "node:fs";
import { gunzipSync, gzipSync } from "node:zlib";
import Database from "better-sqlite3";
import { redactText, redactValue, TERMINAL_STATES } from "@agent-plane/core";
import type { Db } from "../db/index.js";
import { acquirePlaneLock, waitForPre060Planes } from "../plane-lock.js";
import { holdersOf, listLocal, takeBackup } from "./backup.js";

/** SQL, over the row `x`, that gives the mission a row belongs to. `null`: the table belongs to no mission. */
const BY_TASK = "x.task_id";
const BY_SESSION = "(SELECT r.task_id FROM runs r WHERE r.id = x.session_id)";

export const COLUMNS: Record<string, { owner: string | null; columns: string[] }> = {
  tasks: { owner: "x.id", columns: ["goal", "envelope", "intent_json"] },
  task_decisions: { owner: BY_TASK, columns: ["text"] },
  task_links: { owner: BY_TASK, columns: ["note"] },
  events: { owner: "(SELECT r.task_id FROM runs r WHERE r.id = x.run_id)", columns: ["summary", "payload", "raw"] },
  event_archives: { owner: BY_TASK, columns: ["data"] },
  runs: { owner: BY_TASK, columns: ["outcome"] },
  checkpoints: { owner: BY_TASK, columns: ["envelope_snapshot", "diff_stat", "activity_summary", "reason"] },
  handoff_envelopes: { owner: BY_TASK, columns: ["envelope", "reason"] },
  execution_requests: { owner: BY_TASK, columns: ["request_json"] },
  execution_results: { owner: BY_SESSION, columns: ["outcome", "result"] },
  execution_attempts: { owner: BY_TASK, columns: ["reason"] },
  dispatches: { owner: BY_TASK, columns: ["reason"] },
  verification_runs: { owner: BY_SESSION, columns: ["evaluation", "artifacts", "interruption_reason"] },
  approvals: { owner: BY_SESSION, columns: ["delivery_note"] },
  approval_replies: { owner: "(SELECT r.task_id FROM approvals a JOIN runs r ON r.id = a.session_id WHERE a.id = x.approval_id)", columns: ["answers"] },
  session_inputs: { owner: BY_TASK, columns: ["text", "reason"] },
  session_input_attempts: { owner: "(SELECT m.task_id FROM session_inputs m WHERE m.id = x.message_id)", columns: ["provider_receipt", "diagnostic"] },
  session_input_events: { owner: BY_TASK, columns: ["reason"] },
  scheduler_events: { owner: BY_TASK, columns: ["payload"] },
  wait_conditions: { owner: BY_TASK, columns: ["history", "reason", "continuation"] },
  schedule_occurrences: { owner: BY_TASK, columns: ["intent_json"] },
  idempotency_records: { owner: BY_TASK, columns: ["response_json"] },
  routing_decisions: { owner: BY_TASK, columns: ["explanation"] },
  comparisons: { owner: BY_TASK, columns: ["reason"] },
  guard_directives: { owner: BY_SESSION, columns: ["payload"] },
  mission_ideas: { owner: null, columns: ["draft_json"] },
};

/** Rows per `table.column`. */
export type Counts = Record<string, number>;
export interface CleanupReport {
  /** Rows with a secret the cleanup hides: found by a dry run, changed by a real one. */
  cleaned: Counts;
  /** Rows with a secret in a mission that has not ended. Not changed; run again when it ends. */
  inUse: Counts;
  /** Rows with a secret in a column the cleanup never changes. */
  left: Counts;
}

export class CleanupRefused extends Error {
  constructor(message: string) { super(message); this.name = "CleanupRefused"; }
}

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
const bump = (counts: Counts, key: string) => { counts[key] = (counts[key] ?? 0) + 1; };

/** The text as it would be saved today. JSON goes through its values, so it stays valid JSON. */
export function cleanText(text: string): string {
  if (/^\s*[{["]/.test(text)) {
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { return redactText(text); }
    const safe = JSON.stringify(redactValue(parsed));
    return safe === JSON.stringify(parsed) ? text : safe;
  }
  return redactText(text);
}

/** An archive is a gzipped list of `events` rows (`EventRetention`), whose payload and raw are JSON text. */
function cleanArchive(data: Buffer): Buffer {
  let events: Array<Record<string, unknown>>;
  // A parser's own message quotes the text it failed on, so it must not get out.
  try { events = JSON.parse(gunzipSync(data).toString("utf8")) as typeof events; } catch { throw new CleanupRefused("an event archive can't be read: nothing was changed"); }
  let changed = false;
  for (const event of events) {
    for (const column of COLUMNS.events!.columns) {
      const value = event[column];
      if (typeof value !== "string") continue;
      const safe = cleanText(value);
      if (safe !== value) { event[column] = safe; changed = true; }
    }
  }
  return changed ? gzipSync(JSON.stringify(events)) : data;
}

function cleanCell(value: unknown): unknown {
  if (typeof value === "string") return cleanText(value);
  return Buffer.isBuffer(value) ? cleanArchive(value) : value;
}

/** Reads every row once. With `apply` it also changes them; the caller holds the transaction. */
export function cleanRows(db: Db, apply: boolean): CleanupReport {
  const report: CleanupReport = { cleaned: {}, inUse: {}, left: {} };
  const ended = TERMINAL_STATES.map((s) => `'${s}'`).join(",");
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").pluck().all() as string[];
  for (const table of tables) {
    // The database may be older or newer than this code: only what is there is read.
    const present = (db.pragma(`table_info(${quote(table)})`) as Array<{ name: string }>).map((c) => c.name);
    const plan = COLUMNS[table];
    const mine = (plan?.columns ?? []).filter((c) => present.includes(c));
    const rest = present.filter((c) => !mine.includes(c));
    // A row whose mission is not known counts as in use, so a doubt never changes a row.
    const free = !plan ? "0" : plan.owner === null ? "1" : `EXISTS (SELECT 1 FROM tasks t WHERE t.id = ${plan.owner} AND t.state IN (${ended}))`;
    const page = db.prepare(`SELECT x.rowid AS "#row", ${free} AS "#free", ${present.map((c) => `x.${quote(c)}`).join(", ")} FROM ${quote(table)} x WHERE x.rowid > ? ORDER BY x.rowid LIMIT 200`);
    let after = Number.MIN_SAFE_INTEGER;
    for (;;) {
      const rows = page.all(after) as Array<Record<string, unknown>>;
      if (!rows.length) break;
      for (const row of rows) {
        after = row["#row"] as number;
        const updates: Array<[string, unknown]> = [];
        for (const column of mine) {
          const safe = cleanCell(row[column]);
          if (safe === row[column]) continue;
          if (row["#free"]) { updates.push([column, safe]); bump(report.cleaned, `${table}.${column}`); }
          else bump(report.inUse, `${table}.${column}`);
        }
        for (const column of rest) {
          const value = row[column];
          if (typeof value === "string" && cleanText(value) !== value) bump(report.left, `${table}.${column}`);
        }
        if (apply && updates.length) {
          db.prepare(`UPDATE ${quote(table)} SET ${updates.map(([c]) => `${quote(c)} = ?`).join(", ")} WHERE rowid = ?`).run(...updates.map(([, v]) => v), after);
        }
      }
    }
  }
  return report;
}

/** Copies of the database on this machine that still hold the old values: backups and databases a restore moved aside. */
export function otherCopies(dbPath: string, localDir: string): string[] {
  const dir = dirname(dbPath);
  const aside = existsSync(dir) ? readdirSync(dir).filter((n) => n.startsWith(`${basename(dbPath)}.pre-restore-`) && !/-(wal|shm)$/.test(n)) : [];
  return [...listLocal(localDir).map((n) => join(localDir, n)), ...aside.map((n) => join(dir, n))];
}

/** Counts only: a read-only connection, no migration, and the plane may keep running. */
export function previewCleanup(dbPath: string): CleanupReport {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try { return db.transaction(() => cleanRows(db, false))(); } finally { db.close(); }
}

/**
 * The real cleanup. The plane must be stopped. It takes a backup first (its own way back, which
 * holds the old values), changes all rows in one transaction, then rewrites the file, so the old
 * values are not left in free pages or in the write-ahead log. Running it again is safe.
 */
export async function applyCleanup(o: { dbPath: string; dir: string; localDir: string; keepDays: number; now?: () => Date; procRoot?: string }): Promise<CleanupReport & { backup: string }> {
  if (!existsSync(o.dbPath)) throw new CleanupRefused(`${o.dbPath} does not exist`);
  const lock = acquirePlaneLock(o.dir);
  try {
    const holders = holdersOf(o.dbPath, o.procRoot);
    if (holders.length > 0) throw new CleanupRefused(`process(es) ${holders.join(", ")} hold ${o.dbPath} open: stop the plane first`);
    const db = new Database(o.dbPath, { fileMustExist: true });
    try {
      await waitForPre060Planes(db);
      const backup = await takeBackup({ dbPath: o.dbPath, localDir: o.localDir, keepDays: o.keepDays, ...(o.now ? { now: o.now } : {}) });
      db.pragma("foreign_keys = ON");
      db.pragma("secure_delete = ON");
      const report = db.transaction(() => {
        const done = cleanRows(db, true);
        if (Object.keys(cleanRows(db, false).cleaned).length) throw new CleanupRefused("a cleaned row still matches the rules: nothing was changed");
        return done;
      }).immediate();
      try {
        db.exec("VACUUM");
        const [checkpoint] = db.pragma("wal_checkpoint(TRUNCATE)") as Array<{ busy: number }>;
        if (checkpoint?.busy) throw new Error("another process reads the database");
      } catch (err) {
        throw new Error(`the rows are cleaned, but the old values may still be in unused parts of the file (${err instanceof Error ? err.message : String(err)}). Run the cleanup again`);
      }
      if (db.pragma("integrity_check", { simple: true }) !== "ok") throw new Error(`the database failed its integrity check after the cleanup: restore ${backup.path}`);
      return { ...report, backup: backup.path };
    } finally { db.close(); }
  } finally { lock.release(); }
}
