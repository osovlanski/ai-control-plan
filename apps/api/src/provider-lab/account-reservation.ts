import type Database from "better-sqlite3";
import { jcs } from "@agent-plane/core";

export interface AccountCap {
  accountHash: string;
  requests: number;
  dailyRequests: number;
  microUsd: number;
  quotaUnits: number;
}

export interface AccountLimits extends AccountCap {
  maxMicroUsdPerClaim: number;
  maxQuotaUnitsPerClaim: number;
}

export function initAccountLedger(db: Database.Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS lab_account_cap_v1(account TEXT PRIMARY KEY, policy TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS lab_account_target_v1(target TEXT PRIMARY KEY, pool TEXT UNIQUE NOT NULL, account TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS lab_account_hold_v1(
      claim TEXT PRIMARY KEY, account TEXT NOT NULL, microUsd INTEGER NOT NULL, quotaUnits INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS lab_account_hold_idx_v1 ON lab_account_hold_v1(account)`);
}

interface Charge {
  microUsd: number; quotaUnits: number;
  started: number; finished: number | null; cooldown: number; outcome: string | null;
}

const day = 86400000;

// Count recovery cycles across targets and restarts. A successful response
// resets the streak but does not replenish the account's recovery allowance.
function throttle(rows: Charge[], now: number) {
  let streak = 0, cycles = 0;
  for (const r of rows) {
    if (r.outcome !== "429") { streak = 0; continue; }
    if (++streak === 3) {
      if (cycles === 3) return "halted";
      const delay = 300000 * 2 ** cycles++;
      if (now < r.finished! + delay) return "wait";
      streak = 0;
    }
  }
}

// Called under the same BEGIN IMMEDIATE as the slot reservation. Holds
// are worst-case commitments and survive interrupted or unknown outcomes.
export function accountLedger(db: Database.Database, target: string, pool: string, limits?: AccountLimits) {
  if (!db.inTransaction) throw new Error("Missing reservation transaction");
  const existing = db.prepare("SELECT * FROM lab_account_target_v1 WHERE target=? OR pool=?")
    .all(target,pool) as {target:string;pool:string;account:string}[];
  if (existing.some(e => e.target !== target || e.pool !== pool || limits?.accountHash !== e.account)) {
    throw new Error("Account binding changed");
  }
  if (limits === undefined) return;
  const {accountHash:account, requests, dailyRequests, microUsd, quotaUnits,
    maxMicroUsdPerClaim:usd, maxQuotaUnitsPerClaim:units} = limits;
  if (typeof account !== "string" || !/^[a-f0-9]{64}$/.test(account) ||
      ![requests,dailyRequests,microUsd,quotaUnits,usd,units].every(n=>Number.isSafeInteger(n) && n>=0)) {
    throw new Error("Invalid account cap");
  }
  const policy = jcs([requests,dailyRequests,microUsd,quotaUnits]);
  db.prepare("INSERT OR IGNORE INTO lab_account_cap_v1 VALUES(?,?)").run(account,policy);
  if (!db.prepare("SELECT 1 FROM lab_account_cap_v1 WHERE account=? AND policy=?").get(account,policy)) {
    throw new Error("Account cap changed");
  }
  if (!existing.length) {
    if (db.prepare("SELECT 1 FROM lab_reservation_v1 WHERE pool=?").get(pool)) throw new Error("Unverified account history");
    db.prepare("INSERT INTO lab_account_target_v1 VALUES(?,?,?)").run(target,pool,account);
  }

  return (claim: string, now: number, minimum: number, gemini: boolean) => {
    db.prepare(`UPDATE lab_reservation_v1 SET outcome='unknown', finished=deadline
      WHERE outcome IS NULL AND deadline<=? AND claim IN
      (SELECT claim FROM lab_account_hold_v1 WHERE account=?)`).run(now,account);
    const rows = db.prepare(`SELECT h.microUsd,h.quotaUnits,r.started,r.finished,r.cooldown,r.outcome
      FROM lab_account_hold_v1 h JOIN lab_reservation_v1 r USING(claim)
      WHERE h.account=? ORDER BY r.started,r.rowid`).all(account) as Charge[];
    if (rows.some(r => (r.finished ?? r.started) > now)) throw new Error("Account clock moved backwards");
    if (rows.some(r => !r.outcome)) return "in-flight";
    const paused = throttle(rows,now);
    if (paused) return paused;
    const last = rows.at(-1);
    if (last && (now < last.cooldown || (gemini && now < last.started + 12000))) return "wait";
    if (rows.filter(r=>Math.floor(r.started/day) === Math.floor(now/day)).length >= dailyRequests) return "wait";
    if (rows.length + minimum > requests ||
        rows.reduce((left,r)=>left-r.microUsd,microUsd) < minimum * usd ||
        rows.reduce((left,r)=>left-r.quotaUnits,quotaUnits) < minimum * units) return "budget";
    db.prepare("INSERT INTO lab_account_hold_v1 VALUES(?,?,?,?)").run(claim,account,usd,units);
  };
}
