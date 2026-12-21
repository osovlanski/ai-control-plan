import type { Db } from "../db/index.js";
import { readAdmission } from "../db/workspace-admission.js";

export type TaskTicket = Readonly<{ epoch: string; generation: number }> | null;

export class AdmissionBlocked extends Error {
  constructor() { super("task admission blocked"); }
}

/** One gate per workspace. Capture before async request handling, never on retry. */
export class TaskAdmission {
  constructor(private db: Db, private workspace: string) {}

  capture(): TaskTicket {
    try {
      const { phase, epoch, generation } = readAdmission(this.db, this.workspace);
      return phase === "open" ? Object.freeze({ epoch, generation }) : null;
    } catch {
      // Includes an empty migration, unreadable history and workspace mismatch.
      return null;
    }
  }

  checkInsert(ticket?: TaskTicket): void {
    if (!this.db.inTransaction || !ticket) throw new AdmissionBlocked();
    const current = this.capture();
    if (!current || ticket.epoch !== current.epoch || ticket.generation !== current.generation) {
      throw new AdmissionBlocked();
    }
  }
}
