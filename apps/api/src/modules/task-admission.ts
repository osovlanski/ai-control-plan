import type { Db } from "../db/index.js";
import { readAdmission } from "../db/workspace-admission.js";

/**
 * The workspace generation a request was made in, or null when the workspace was not open.
 * It is the request's authority for its whole life: carry it through awaits, never capture again
 * for the same request. A durable wait or queue row is demand, not authority, so a later tick may
 * serve it under its own ticket.
 */
export type TaskTicket = Readonly<{ epoch: string; generation: number }> | null;
/**
 * What a request leaves behind that may still act for it, and so keeps that request's ticket. `start` is a
 * task's direct or parallel start, by task id; `attempt` is one granted without a dispatch, or one that entered.
 */
type Reserved = "dispatch" | "autopilot_attempt" | "start" | "attempt";

export const ADMISSION_BLOCKED = "task admission blocked";
export class AdmissionBlocked extends Error {
  constructor() { super(ADMISSION_BLOCKED); }
}

/** One gate per workspace. Capture before async request handling, never on retry. */
export class TaskAdmission {
  private underway = new Map<number, { what: string; since: string }>();
  private lastCall = 0;

  constructor(private db: Db, private workspace: string) {}

  /**
   * Runs a guarded call that leaves no row behind, so that a close can wait for it. Prove the ticket and call this
   * in the same synchronous step. Kept in memory: the call dies with the process, and so does its record.
   */
  async track<T>(what: string, call: () => T | Promise<T>): Promise<T> {
    const id = ++this.lastCall;
    this.underway.set(id, { what, since: new Date().toISOString() });
    try { return await call(); } finally { this.underway.delete(id); }
  }

  calls(): { id: number; what: string; since: string }[] {
    return [...this.underway].map(([id, call]) => ({ id, ...call }));
  }

  capture(): TaskTicket {
    try {
      const { phase, epoch, generation } = readAdmission(this.db, this.workspace);
      return phase === "open" ? Object.freeze({ epoch, generation }) : null;
    } catch {
      // Includes an empty migration, unreadable history and workspace mismatch.
      return null;
    }
  }

  /**
   * Whether the ticket still holds right now. Only an early stop before work that no transaction
   * can cover (a fetch, a GitHub call); anything written must use `check` in its own transaction.
   */
  holds(ticket?: TaskTicket): boolean {
    const current = ticket ? this.capture() : null;
    return !!ticket && !!current && ticket.epoch === current.epoch && ticket.generation === current.generation;
  }

  /**
   * Whether what was made under this ticket can never act again: the workspace has a readable state and it is
   * not the ticket's. Generations only move forward, so the answer stays true. Unlike `!holds`, an unreadable
   * state is not proof: it stops new work, but nothing may be given up on it.
   */
  over(ticket?: TaskTicket): boolean {
    try {
      const { phase, epoch, generation } = readAdmission(this.db, this.workspace);
      return !(phase === "open" && ticket?.epoch === epoch && ticket.generation === generation);
    } catch {
      return false;
    }
  }

  /** Inside the writer transaction that depends on it, so the answer and the writes commit together. */
  check(ticket?: TaskTicket): void {
    if (!this.db.inTransaction || !this.holds(ticket)) throw new AdmissionBlocked();
  }

  /** Records the ticket a reservation was made under, in the transaction that writes the reservation. */
  issue(kind: Reserved, subject: string, ticket?: TaskTicket): void {
    this.check(ticket);
    // A task can be started again by a later request, which then answers for it. Nothing else is ever issued twice.
    this.db.prepare(`${kind === "start" ? "INSERT OR REPLACE" : "INSERT"} INTO admission_permits (kind, subject, epoch, generation) VALUES (?, ?, ?, ?)`)
      .run(kind, subject, ticket!.epoch, ticket!.generation);
  }

  /** An operator's request takes over an Autopilot attempt whose own generation is over. Nothing renews by itself. */
  renew(attemptId: string, ticket?: TaskTicket): void {
    this.check(ticket);
    this.db.prepare("INSERT OR REPLACE INTO admission_permits (kind, subject, epoch, generation) VALUES ('autopilot_attempt', ?, ?, ?)")
      .run(attemptId, ticket!.epoch, ticket!.generation);
  }

  /** The ticket a reservation was made under; null when none was recorded, which authorizes nothing. */
  issued(kind: Reserved, subject: string): TaskTicket {
    const row = this.db.prepare("SELECT epoch, generation FROM admission_permits WHERE kind = ? AND subject = ?")
      .get(kind, subject) as { epoch: string; generation: number } | undefined;
    return row ? Object.freeze(row) : null;
  }
}

/**
 * Runs `work` in one transaction. With a gate the transaction takes the write lock first and
 * proves the ticket, so a close either waits for it or makes it write nothing. Without a gate (the
 * unguarded composition) it is the plain transaction it always was.
 */
export function admitted<T>(db: Db, gate: TaskAdmission | undefined, ticket: TaskTicket | undefined, work: () => T): T {
  if (!gate) return db.transaction(work)();
  return db.transaction(() => { gate.check(ticket); return work(); }).immediate();
}
