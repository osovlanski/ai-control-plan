import type { Db } from "../db/index.js";
import { lastAdmission, recordAdmission } from "../db/workspace-admission.js";
import type { AutopilotService } from "./autopilot.js";
import type { TaskAdmission } from "./task-admission.js";

/**
 * Agentic OS D-1: what a closing workspace still waits for. Something is outstanding when it was let out before the
 * close and may still act outside the database, or when nobody knows yet whether it did. Demand is not outstanding:
 * a wait, a schedule, a queued run or message, and work parked for the operator start nothing without a new ticket.
 */
export interface Outstanding {
  kind: "task" | "run" | "attempt" | "dispatch" | "handoff" | "input" | "approval" | "acceptance" | "reservation" | "mutation" | "call";
  id: string;
  /** The row's own state, or what a `call` is doing. */
  state: string;
  taskId: string | null;
  since: string;
}

/** setup/aos-deploy waits for the same rows before it restarts the plane, with a copy of these queries: change both. */
export const SOURCES: Record<Exclude<Outstanding["kind"], "call">, string> = {
  task: "SELECT id, state, id AS taskId, updated_at AS since FROM tasks WHERE state IN ('ROUTING','RUNNING','HANDING_OFF')",
  // A lease left on an ended run is only a leftover: nothing clears it, and the attempt below answers for the process.
  run: "SELECT id, COALESCE(session_state, state) AS state, task_id AS taskId, started_at AS since FROM runs WHERE ended_at IS NULL",
  // A run can be over while its provider process is not: only exit evidence, or the operator, settles an attempt.
  attempt: "SELECT attempt_id AS id, state, task_id AS taskId, COALESCE(entered_at, created_at) AS since FROM execution_attempts WHERE state NOT IN ('queued','settled','dropped')",
  dispatch: "SELECT dispatch_id AS id, phase AS state, task_id AS taskId, created_at AS since FROM dispatches WHERE phase IN ('reserved','start_attempted')",
  handoff: "SELECT id, state, task_id AS taskId, updated_at AS since FROM handoff_envelopes WHERE state IN ('claimed','start_ambiguous')",
  input: `SELECT a.attempt_id AS id, a.outcome AS state, i.task_id AS taskId, a.started_at AS since
    FROM session_input_attempts a JOIN session_inputs i ON i.id = a.message_id WHERE a.outcome = 'in_flight'`,
  approval: `SELECT a.id, a.state, r.task_id AS taskId, a.updated_at AS since
    FROM approvals a JOIN runs r ON r.id = a.session_id WHERE a.state = 'delivering' AND r.ended_at IS NULL`,
  acceptance: `SELECT r.id, r.state, a.task_id AS taskId, r.started_at AS since
    FROM acceptance_runs r JOIN autopilot_attempts a ON a.id = r.attempt_id WHERE r.state IN ('preparing','running')`,
  reservation: "SELECT id, state, task_id AS taskId, created_at AS since FROM autopilot_attempts WHERE state = 'reserving'",
  mutation: `SELECT CAST(m.id AS TEXT) AS id, m.kind || ':' || COALESCE(m.outcome, 'sent') AS state, a.task_id AS taskId, m.issued_at AS since
    FROM autopilot_publication_mutations m JOIN autopilot_publications p ON p.id = m.publication_id JOIN autopilot_attempts a ON a.id = p.attempt_id
    WHERE (m.outcome IS NULL OR m.outcome = 'unknown') AND m.resolved_at IS NULL`,
};

/** `gate` must be the one the running server uses: it alone knows the calls that have no row. */
export function outstanding(db: Db, gate: TaskAdmission): Outstanding[] {
  const rows = Object.entries(SOURCES).flatMap(([kind, sql]) =>
    (db.prepare(sql).all() as Omit<Outstanding, "kind">[]).map(row => ({ kind: kind as Outstanding["kind"], ...row })));
  return [...rows, ...gate.calls().map(c => ({ kind: "call" as const, id: String(c.id), state: c.what, taskId: null, since: c.since }))]
    .sort((a, b) => a.since < b.since ? -1 : a.since > b.since ? 1 : 0);
}

export class StillOutstanding extends Error {
  constructor(readonly items: Outstanding[]) { super(`${items.length} item(s) still outstanding`); }
}

type Transition = Extract<Parameters<typeof recordAdmission>[1], { expected: object }>;
export type AdmissionRequest = Omit<Transition, "action" | "drainMinutes">;

/**
 * Begins a close. A running Autopilot goes to `draining` with it, so that a later reopen does not start it again:
 * only an operator's start does. Sessions keep running; `drainMinutes` is when the close starts to wait for the operator.
 */
export function closeAdmission(db: Db, autopilot: Pick<AutopilotService, "runState" | "stop">, request: AdmissionRequest, drainMinutes: number) {
  return recordAdmission(db, { ...request, action: "close", drainMinutes }, () => {
    if (autopilot.runState() === "running") autopilot.stop("drain");
  });
}

/**
 * The only way the plane moves from closing to closed: the proof that nothing is outstanding and the transition are
 * one transaction, in the process that made the calls. Throws `StillOutstanding`, and then nothing changed.
 */
export function settleAdmission(db: Db, gate: TaskAdmission, request: AdmissionRequest) {
  return recordAdmission(db, { ...request, action: "settle" }, () => {
    const items = outstanding(db, gate);
    if (items.length) throw new StillOutstanding(items);
  });
}

/**
 * Closed normally means that nothing is outstanding. A crash, a restored backup or the first set-up can put a workspace
 * in that phase with work whose outcome nobody knows yet, so the same proof is made again before new work may start.
 */
export function reopenAdmission(db: Db, gate: TaskAdmission, request: AdmissionRequest) {
  return recordAdmission(db, { ...request, action: "reopen" }, () => {
    const items = outstanding(db, gate);
    if (items.length) throw new StillOutstanding(items);
  });
}

export interface AdmissionStatus {
  workspace: string;
  /** `unknown`: never initialized, or its history does not read as valid. New work is refused in that state. */
  phase: "open" | "closing" | "closed" | "sealed" | "unknown";
  epoch: string | null;
  generation: number | null;
  prior: "open" | "closed" | null;
  since: string | null;
  outstanding: Outstanding[];
  /** Whether a settle asked for now would be accepted. Reading it changes nothing. */
  canSettle: boolean;
  /** While closing with a time limit: when it ends. */
  deadline: string | null;
  /** The limit is over and something still runs, so the operator decides: wait longer, or stop it. */
  needsOperator: boolean;
  /** What may start by itself once the workspace is open again. */
  demand: { waits: number; schedules: number; queuedRuns: number };
}

const count = (db: Db, sql: string) => (db.prepare(sql).get() as { n: number }).n;

/** One consistent read. It writes nothing and repairs nothing. */
export function admissionStatus(db: Db, workspace: string, gate: TaskAdmission, now = new Date()): AdmissionStatus {
  return db.transaction((): AdmissionStatus => {
    const items = outstanding(db, gate);
    const demand = {
      waits: count(db, "SELECT COUNT(*) AS n FROM wait_conditions WHERE state = 'active'"),
      schedules: count(db, "SELECT COUNT(*) AS n FROM schedules WHERE enabled = 1"),
      queuedRuns: count(db, "SELECT COUNT(*) AS n FROM schedule_occurrences WHERE outcome = 'queued'"),
    };
    try {
      const { request, state, at } = lastAdmission(db, workspace);
      const deadline = request.action === "close" && "drainMinutes" in request
        ? new Date(Date.parse(at) + request.drainMinutes * 60_000).toISOString() : null;
      return { ...state, since: at, outstanding: items, canSettle: state.phase === "closing" && !items.length,
        deadline, needsOperator: !!deadline && !!items.length && now.toISOString() >= deadline, demand };
    } catch {
      return { workspace, phase: "unknown", epoch: null, generation: null, prior: null, since: null, outstanding: items, canSettle: false, deadline: null, needsOperator: false, demand };
    }
  })();
}
