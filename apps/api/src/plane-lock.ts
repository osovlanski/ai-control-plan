/**
 * One live plane per workspace database (#272 round 5). Boot recovery clears every lease and decides
 * every live session on the premise that whatever held them is dead, so a second plane booting
 * beside a running one would fail its sessions. The entry therefore refuses to boot while another
 * plane holds the workspace.
 *
 * The lock is an exclusive SQLite transaction held open on a file of its own: the kernel drops its
 * file lock when the holder dies, whatever way it dies, so there is no stale-lock case and no pid
 * or start-time guess. Only the entry takes it; `buildServer` composes whatever it is given.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import type { Db } from "./db/index.js";

export const PLANE_LOCK_FILE = "plane.lock.db";

export class PlaneLockHeldError extends Error {
  constructor(readonly path: string) {
    super(`Another plane is running on this workspace (lock ${path}). Stop it first; two planes on one database would fail each other's sessions.`);
    this.name = "PlaneLockHeldError";
  }
}

export interface PlaneLock { release(): void }

/** Held for the life of the process: a lock whose handle is collected closes its connection and drops the lock. */
const heldLocks = new Set<Database.Database>();

/** Takes the workspace's lock, or throws `PlaneLockHeldError` at once when another process holds it. */
export function acquirePlaneLock(dir: string): PlaneLock {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, PLANE_LOCK_FILE);
  const lockDb = new Database(path, { timeout: 0 });
  try {
    lockDb.exec("BEGIN EXCLUSIVE");
  } catch (err) {
    lockDb.close();
    if ((err as { code?: string }).code === "SQLITE_BUSY") throw new PlaneLockHeldError(path);
    throw err;
  }
  heldLocks.add(lockDb);
  return { release: () => { if (heldLocks.delete(lockDb)) lockDb.close(); } };
}

/**
 * Migration 060 records a lease's holder; a plane from before it does not. A session lease with no
 * holder that has not expired belongs to such a plane that is still running (or died within one lease
 * TTL), and the lock cannot see it. Snapshots those leases with their heartbeat counters, waits out
 * the latest expiry, and refuses to boot when any of them advanced meanwhile (a renewal, even one
 * followed by a release) or a new one appeared: its plane is alive. A dead plane's counters stand
 * still, and boot goes on once they lapse. A legacy run of an old plane holds no lease and cannot
 * be seen: stop the old plane first.
 */
export async function waitForPre060Planes(db: Db, opts: { now?: () => Date; sleep?: (ms: number) => Promise<void> } = {}): Promise<void> {
  const now = opts.now ?? (() => new Date());
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const open = () => db.prepare(
    "SELECT id, lease_token, lease_expires_at, heartbeat_seq FROM runs WHERE lease_token IS NOT NULL AND lease_incarnation IS NULL AND ended_at IS NULL AND lease_expires_at > ?",
  ).all(now().toISOString()) as { id: string; lease_token: string; lease_expires_at: string; heartbeat_seq: number }[];
  const before = open();
  if (!before.length) return;
  const latest = before.reduce((m, r) => (r.lease_expires_at > m ? r.lease_expires_at : m), "");
  await sleep(Math.max(0, new Date(latest).getTime() - now().getTime()) + 1_000);
  const seen = new Map(before.map((r) => [r.id, r.heartbeat_seq]));
  const moved = db.prepare("SELECT id, heartbeat_seq FROM runs WHERE id IN (" + before.map(() => "?").join(",") + ")")
    .all(...before.map((r) => r.id)) as { id: string; heartbeat_seq: number }[];
  if (moved.some((r) => r.heartbeat_seq !== seen.get(r.id)) || open().length) {
    throw new Error("A plane from before migration 060 is still running (its lease was renewed). Stop it before booting this one.");
  }
}
