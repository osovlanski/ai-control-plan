import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { accountLedger, initAccountLedger, type AccountLimits } from "./account-reservation.js";
import { jcs } from "@agent-plane/core";
import { initGeminiExecution, isGeminiVersion, pinGeminiScope, readGeminiScope,
  recordGeminiReceipt, validGeminiReceipt, type GeminiExecutionReceipt, type GeminiExecutionScope,
} from "./gemini-execution.js";

const second = 1000, hour = 3600 * second, day = 24 * hour;
const date = (t: number) => Math.floor(t / day);
const id = (s: string) => typeof s === "string" && /^[a-zA-Z0-9_.:-]{1,160}$/.test(s);
const digest = (s: string) => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);

export interface LabSchedule {
  campaign: string;
  // Dedicated per-target pool when an account grant spans multiple targets.
  pool: string;
  // Caller binds exact execution scope including tool access, login, effort and resolved model.
  targetHash: string;
  manifestHash: string;
  track: "gab1" | "S" | "G" | "A-native" | "A-common";
  // Already ordered and pinned. Never regenerate the schedule on restart.
  windows: { slotId: string; family: string; caseId: string }[][];
}

const sizes = { gab1: 24, S: 9, G: 18, "A-native": 12, "A-common": 12 };
function validate(plan: LabSchedule) {
  const gemini = plan.track === "gab1";
  if (!id(plan.campaign) || !id(plan.pool) || !digest(plan.targetHash) || !digest(plan.manifestHash) ||
      !Object.hasOwn(sizes, plan.track) || !(plan.windows.length === 2 || (gemini && plan.windows.length === 3))) {
    throw new Error("Invalid lab schedule");
  }
  const slots = new Set<string>();
  let corpus: string | undefined;
  for (const window of plan.windows) {
    if (window.length !== sizes[plan.track]) throw new Error("Incomplete schedule");
    const families = new Set(window.map(s => s.family));
    const cases = new Set(window.map(s => s.caseId));
    const width = plan.track === "S" ? 3 : 6;
    if (cases.size !== (gemini ? 24 : width) || families.size !== (gemini ? 3 : width)) {
      throw new Error("Wrong family or case count");
    }
    const counts = new Map([...families].map(f => [f, 0]));
    const repeats = new Map([...cases].map(c => [c, 0]));
    const pairs = new Set<string>();
    for (const { slotId, family, caseId } of window) {
      if (![slotId, family, caseId].every(id) || slots.has(slotId)) throw new Error("Invalid or duplicate slot");
      slots.add(slotId);
      pairs.add(jcs([family, caseId]));
      counts.set(family, counts.get(family)! + 1);
      repeats.set(caseId, repeats.get(caseId)! + 1);
      const frequencies = [...counts.values()];
      if (Math.max(...frequencies) - Math.min(...frequencies) > 1) throw new Error("Unbalanced prefix");
    }
    const key = jcs([...pairs].sort());
    if (pairs.size !== cases.size || new Set(repeats.values()).size !== 1 || (corpus && corpus !== key)) {
      throw new Error("Inconsistent schedule corpus");
    }
    corpus = key;
  }
}

export const outcomes = ["answered", "model-failed", "timeout", "429", "503", "provider-error", "harness-fault"] as const;
export type Outcome = typeof outcomes[number];
interface Attempt {
  campaign: string; slot: string; window: number; pass: number; started: number;
  finished: number | null; cooldown: number; outcome: Outcome | "unknown" | null;
}
export interface Reservation { claim: string; slotId: string; window: number; pass: number; deadlineMs: number }
type Decision = { status: "reserved"; reservation: Reservation } |
  { status: "complete" | "abandoned" | "halted" | "budget" | "in-flight" | "wait" };

function clock(now: number) {
  if (!Number.isSafeInteger(now) || now < 0 || now > 8.64e15) throw new Error("Invalid schedule clock");
}

export interface RehearsalLimits {
  policyHash: string;
  total: number;
  daily: number;
  expiresAtMs: number;
  account?: AccountLimits;
  geminiExecution?: GeminiExecutionScope;
}

/** Dedicated offline SQLite database. Each reservation is committed before returning. */
export function labSchedule(db: Database.Database, input: LabSchedule, limits?: RehearsalLimits) {
  if (db.inTransaction) throw new Error("Independent transaction required");
  const plan = structuredClone(input);
  validate(plan);
  const bounds = structuredClone(limits);
  if (bounds !== undefined && (!digest(bounds.policyHash) ||
      ![bounds.total,bounds.daily,bounds.expiresAtMs].every(v => Number.isSafeInteger(v) && v > 0))) {
    throw new Error("Invalid rehearsal limits");
  }
  const { campaign, pool, track, windows } = plan;
  const gemini = track === "gab1";
  const execution = bounds?.geminiExecution;
  if (execution && (!gemini || !bounds?.account || !isGeminiVersion(execution.requestedModel) ||
      !isGeminiVersion(execution.expectedVersion))) throw new Error("Invalid Gemini execution scope");
  const timeout = (gemini ? 120 : track.startsWith("A-") ? 1200 : 300) * second;
  const passes = windows.map((window, index) => ({ window, index, pass: 1 }));
  if (gemini) {
    passes.splice(2, 0, ...passes.slice(0, 2).map(stage => ({ ...stage, pass: 2 })));
  }
  const hash = createHash("sha256").update(jcs(plan)).digest("hex");
  initAccountLedger(db);
  initGeminiExecution(db);
  db.exec(`CREATE TABLE IF NOT EXISTS lab_schedule_pool_v1(pool TEXT PRIMARY KEY, track TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS lab_rehearsal_pool_v1(pool TEXT PRIMARY KEY, policy TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS lab_schedule_v1(campaign TEXT PRIMARY KEY, hash TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS lab_reservation_v1(
      claim TEXT PRIMARY KEY, pool TEXT NOT NULL, campaign TEXT NOT NULL, slot TEXT NOT NULL,
      window INTEGER NOT NULL, pass INTEGER NOT NULL, started INTEGER NOT NULL,
      deadline INTEGER NOT NULL, finished INTEGER, cooldown INTEGER DEFAULT 0, outcome TEXT,
      UNIQUE(campaign,slot,pass)
    )`);
  db.prepare("INSERT OR IGNORE INTO lab_schedule_pool_v1 VALUES (?,?)").run(pool, track);
  if (!db.prepare("SELECT 1 FROM lab_schedule_pool_v1 WHERE pool=? AND track=?").get(pool, track)) {
    throw new Error("Incompatible schedule pool");
  }
  db.prepare("INSERT OR IGNORE INTO lab_schedule_v1 VALUES (?,?)").run(campaign, hash);
  if (!db.prepare("SELECT 1 FROM lab_schedule_v1 WHERE campaign=? AND hash=?").get(campaign, hash)) {
    throw new Error("Campaign scope or schedule changed");
  }

  const reserve = db.transaction((now: number): Decision => {
    clock(now);
    // Bind the shared pool on its first rehearsal, before charging anything.
    // An older unbounded pool cannot establish what was spent per claim.
    const pinned = db.prepare("SELECT policy FROM lab_rehearsal_pool_v1 WHERE pool=?").get(pool) as
      {policy:string} | undefined;
    if (pinned || bounds) {
      const policy = bounds && jcs([bounds.policyHash,bounds.total,bounds.daily]);
      if (!bounds || (pinned && pinned.policy !== policy)) throw new Error("Rehearsal policy changed");
      if (!pinned) {
        if (db.prepare("SELECT 1 FROM lab_reservation_v1 WHERE pool=?").get(pool)) {
          throw new Error("Unverified prior charges");
        }
        db.prepare("INSERT INTO lab_rehearsal_pool_v1 VALUES (?,?)").run(pool, policy);
      }
    }
    pinGeminiScope(db, campaign, execution);
    const hold = accountLedger(db,plan.targetHash,pool,bounds?.account);
    // An interrupted request is charged. No automatic replay of an unknown outcome.
    db.prepare(`UPDATE lab_reservation_v1 SET outcome='unknown', finished=deadline
      WHERE pool=? AND outcome IS NULL AND deadline<=?`).run(pool, now);
    const all = db.prepare("SELECT * FROM lab_reservation_v1 WHERE pool=? ORDER BY started,rowid").all(pool) as Attempt[];
    const rows = all.filter(r => r.campaign === campaign);
    if (all.some(r => (r.finished ?? r.started) > now)) throw new Error("Clock moved backwards");
    if (rows.some(r => r.outcome === "harness-fault")) return { status:"halted" };
    if (all.some(r => !r.outcome)) return { status:"in-flight" };
    const last = all.at(-1);
    if (gemini && all.length >= 3 && (!hold || all.slice(-3).some(r=>r.outcome === "503")) &&
        all.slice(-3).every(r => r.outcome === "429" || r.outcome === "503")) {
      return { status:"halted" };
    }
    const cap = Math.min(gemini ? 72 : 2 * sizes[track], bounds?.total ?? Infinity);
    for (const { index, window, pass } of passes) {
      const attempts = rows.filter(r => r.window === index);
      const primary = attempts.filter(r => r.pass === 1);
      const start = primary[0]?.started;
      const lastPrimary = primary.at(-1);
      const expired = start !== undefined && date(now) >= date(start) + 3;
      if (pass === 2 && start !== undefined && date(now + timeout) >= date(start) + 3) continue;
      if (start !== undefined && lastPrimary && date(lastPrimary.finished!) >= date(start) + 3) {
        return { status:"abandoned" };
      }
      const next = pass === 1
        ? window.find(slot => !primary.some(r => r.slot === slot.slotId))
        : window.find(slot => {
          const history = attempts.filter(r => r.slot === slot.slotId);
          return history.length === 1 && ["429","503","timeout","provider-error"].includes(history[0]!.outcome!);
        });
      if (!next) continue;
      if (expired) return { status:"abandoned" };
      if (all.length >= cap || (start === undefined && cap - all.length < window.length)) return { status:"budget" };
      if (bounds && (now + timeout >= bounds.expiresAtMs ||
          all.filter(r => date(r.started) === date(now)).length >= bounds.daily)) return { status:"wait" };
      if (gemini) {
        const prior = rows.find(r => r.window === index - 1);
        if (start === undefined && prior &&
          (date(now) === date(prior.started) || now - prior.started < 12 * hour ||
           Math.floor(now / hour) % 24 === Math.floor(prior.started / hour) % 24)) return { status:"wait" };
        if (all.filter(r => date(r.started) === date(now)).length >= 36 ||
            (pass === 2 && now < lastPrimary!.finished! + 300 * second)) {
          return { status:"wait" };
        }
      }
      if (last && (last.cooldown > now || (gemini && now < last.started + 12 * second))) return { status:"wait" };
      const claim = createHash("sha256").update(jcs([hash, next.slotId, pass])).digest("hex");
      const refused = hold?.(claim,now,start === undefined ? window.length : 1,gemini);
      if (refused) return { status:refused };
      const deadlineMs = now + timeout;
      db.prepare(`INSERT INTO lab_reservation_v1(claim,pool,campaign,slot,window,pass,started,deadline)
        VALUES(?,?,?,?,?,?,?,?)`).run(claim, pool, campaign, next.slotId, index, pass, now, deadlineMs);
      return { status:"reserved", reservation:{ claim, slotId:next.slotId, window:index, pass, deadlineMs } };
    }
    return { status:"complete" };
  });

  function finish(claim: string, now: number, outcome: Outcome | "unknown", retryAfterMs = 0,
    receipt?: GeminiExecutionReceipt) {
    if (db.inTransaction) throw new Error("Independent transaction required");
    clock(now);
    if ((outcome !== "unknown" && !outcomes.includes(outcome)) || !digest(claim) || !Number.isSafeInteger(retryAfterMs) ||
        retryAfterMs < 0 || !Number.isSafeInteger(now + retryAfterMs)) throw new Error("Invalid settlement");
    return db.transaction(() => {
      const expectedVersion = readGeminiScope(db, campaign)?.expectedVersion;
      if (receipt && (!expectedVersion || outcome !== "answered")) throw new Error("Unexpected Gemini execution receipt");
      // A bad or duplicate receipt consumes the original hold and stops the campaign.
      const settled = expectedVersion && outcome === "answered" &&
        (!receipt || !validGeminiReceipt(receipt, expectedVersion) || !recordGeminiReceipt(db, claim, receipt))
        ? "harness-fault" : outcome;
      const result = db.prepare(`UPDATE lab_reservation_v1 SET outcome=?,finished=?,cooldown=?
        WHERE campaign=? AND claim=? AND outcome IS NULL AND started<=? AND deadline>=?`)
        .run(settled, now, now + retryAfterMs, campaign, claim, now, now);
      if (!result.changes) throw new Error("Unknown, late or already settled claim");
      return settled;
    }).immediate();
  }

  function history() {
    return db.prepare("SELECT * FROM lab_reservation_v1 WHERE campaign=? ORDER BY started,rowid")
      .all(campaign) as Attempt[];
  }

  function coverage(now: number) {
    clock(now);
    const rows = history();
    return windows.map((window, index) => {
      const attempts = rows.filter(r => r.window === index);
      const started = attempts[0]?.started;
      const primary = attempts.filter(r => r.pass === 1);
      const complete = primary.length === window.length && primary.every(r => r.outcome !== null);
      // Primary coverage does not improve when retrying failed cases.
      const status = started === undefined ? "pending"
        : date(complete ? primary.at(-1)!.finished! : now) >= date(started) + 3 ? "abandoned"
        : !complete ? "incomplete"
        : primary.some(r => date(r.started) !== date(started)) ? "resumed" : "complete";
      const distinct = new Set(window.filter(s => primary.some(r => r.slot === s.slotId)).map(s => s.caseId));
      return { window:index, status, scheduled:window.length, attempted:primary.length,
        unattempted:window.length - primary.length, distinct:distinct.size, retries:attempts.length - primary.length };
    });
  }

  return {
    reserve(now: number) {
      if (db.inTransaction) throw new Error("Reservations require an independent transaction");
      return reserve.immediate(now);
    },
    finish,
    history, coverage,
  };
}
