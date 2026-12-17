/**
 * Task status v1 reads (docs/contracts/task-status-v1.md, API 2.43). Gathers the facts core
 * `deriveStatus` words: the newest tool / error event and the newest approval request of each
 * task's latest run, the assistants' display names, and (from the caller) the stage, the pause kind,
 * the wait condition and the pool queue position. The wording lives in `@agent-plane/core`; this
 * module only reads, and redacts the sentence the way event summaries are redacted.
 *
 * Bounded: one events query for the whole list (or one task), and each task's latest run is searched
 * only over its newest `STATUS_EVENT_WINDOW` events through the `(run_id, seq)` index, so a run with a
 * long tail of messages costs the same as a short one. COMPLETED and CANCELLED tasks are not read:
 * their status does not depend on events.
 */
import {
  assistantLabel,
  deriveStatus,
  redactText,
  type PauseKind,
  type TaskStage,
  type TaskState,
  type TaskStatus,
  type TaskStatusActivity,
  type TaskStatusFacts,
  type WaitCondition,
} from "@agent-plane/core";
import type { Db } from "../db/index.js";

/** How many of a run's newest events the status looks through. */
export const STATUS_EVENT_WINDOW = 500;

const ACTIVITY_TYPES = "('tool.started','tool.completed','tool.failed','error')";

/**
 * One row per task (not COMPLETED/CANCELLED) with a run: its latest run's newest activity event,
 * the tool name of the call it belongs to, and its newest approval request. `:task` filters to one
 * task when not null.
 */
const STATUS_EVENTS_SQL = `
WITH latest AS (
  SELECT r.task_id, r.id AS run_id,
    ROW_NUMBER() OVER (PARTITION BY r.task_id ORDER BY r.started_at DESC, r.rowid DESC) AS n
  FROM runs r JOIN tasks t ON t.id = r.task_id
  WHERE t.state NOT IN ('COMPLETED', 'CANCELLED') AND (@task IS NULL OR r.task_id = @task)
),
windowed AS (
  SELECT l.task_id, l.run_id,
    COALESCE((SELECT MAX(m.seq) FROM events m WHERE m.run_id = l.run_id), 0) - ${STATUS_EVENT_WINDOW} AS floor_seq
  FROM latest l WHERE l.n = 1
),
picked AS (
  SELECT w.task_id, w.run_id, w.floor_seq,
    (SELECT x.id FROM events x WHERE x.run_id = w.run_id AND x.seq > w.floor_seq AND x.type IN ${ACTIVITY_TYPES}
       ORDER BY x.seq DESC LIMIT 1) AS activity_id,
    (SELECT x.id FROM events x WHERE x.run_id = w.run_id AND x.seq > w.floor_seq AND x.type = 'approval.requested'
       ORDER BY x.seq DESC LIMIT 1) AS approval_id
  FROM windowed w
)
SELECT p.task_id,
  a.type AS activity_type, a.ts AS activity_ts,
  json_extract(a.payload, '$.tool') AS activity_tool,
  json_extract(a.payload, '$.command') AS activity_command,
  json_extract(a.payload, '$.exitCode') AS activity_exit_code,
  json_extract(a.payload, '$.kind') AS activity_error_kind,
  CASE WHEN a.type IN ('tool.completed', 'tool.failed') THEN (
    SELECT json_extract(s.payload, '$.tool') FROM events s
    WHERE s.run_id = p.run_id AND s.seq > p.floor_seq AND s.seq < a.seq AND s.type = 'tool.started'
      AND json_extract(s.payload, '$.toolUseId') = json_extract(a.payload, '$.toolUseId')
    ORDER BY s.seq DESC LIMIT 1) END AS started_tool,
  ap.ts AS approval_ts,
  json_extract(ap.payload, '$.tool') AS approval_tool
FROM picked p
LEFT JOIN events a ON a.id = p.activity_id
LEFT JOIN events ap ON ap.id = p.approval_id`;

interface StatusEventRow {
  task_id: string;
  activity_type: string | null;
  activity_ts: string | null;
  activity_tool: unknown;
  activity_command: unknown;
  activity_exit_code: unknown;
  activity_error_kind: unknown;
  started_tool: unknown;
  approval_ts: string | null;
  approval_tool: unknown;
}

/** What the caller already holds for a task (the list and the detail read gather these anyway). */
export interface TaskStatusInput {
  id: string;
  state: string;
  pauseKind: PauseKind | null;
  stage: TaskStage | undefined;
  wait: WaitCondition | undefined;
  queueAhead?: number;
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

function activityOf(row: StatusEventRow | undefined): TaskStatusActivity | undefined {
  if (!row?.activity_type || !row.activity_ts) return undefined;
  const at = row.activity_ts;
  switch (row.activity_type) {
    case "tool.started": {
      const tool = str(row.activity_tool);
      const command = str(row.activity_command);
      return { kind: "tool-open", ...(tool ? { tool } : {}), ...(command ? { command } : {}), startedAt: at };
    }
    case "tool.completed": {
      const tool = str(row.started_tool);
      return { kind: "tool-done", ...(tool ? { tool } : {}), at };
    }
    case "tool.failed": {
      const tool = str(row.started_tool);
      const exitCode = typeof row.activity_exit_code === "number" && Number.isInteger(row.activity_exit_code) ? row.activity_exit_code : undefined;
      return { kind: "tool-failed", ...(tool ? { tool } : {}), ...(exitCode !== undefined ? { exitCode } : {}), at };
    }
    case "error": {
      const errorKind = str(row.activity_error_kind);
      return { kind: "error", ...(errorKind ? { errorKind } : {}), at };
    }
    default:
      return undefined;
  }
}

/** Every string a client sees passes the event-summary redaction. */
function redactStatus(status: TaskStatus): TaskStatus {
  return {
    ...status,
    text: redactText(status.text),
    ...(status.object !== undefined ? { object: redactText(status.object) } : {}),
    ...(status.tool !== undefined ? { tool: redactText(status.tool) } : {}),
  };
}

export class TaskStatusReader {
  /** The events query, exposed for the query-plan test. */
  static readonly SQL = STATUS_EVENTS_SQL;
  private readonly eventsStmt;
  private readonly assistantsStmt;

  constructor(db: Db) {
    this.eventsStmt = db.prepare(STATUS_EVENTS_SQL);
    this.assistantsStmt = db.prepare("SELECT id, provider FROM assistants");
  }

  /** Status for each given task, in two queries however many tasks there are. */
  statuses(inputs: readonly TaskStatusInput[], only?: string): Map<string, TaskStatus> {
    const rows = new Map<string, StatusEventRow>();
    for (const r of this.eventsStmt.all({ task: only ?? null }) as StatusEventRow[]) rows.set(r.task_id, r);
    const labels: Record<string, string> = {};
    for (const a of this.assistantsStmt.all() as Array<{ id: string; provider: string | null }>) labels[a.id] = assistantLabel(a.provider, a.id);
    const out = new Map<string, TaskStatus>();
    for (const input of inputs) {
      if (!input.stage) continue;
      const row = rows.get(input.id);
      const activity = activityOf(row);
      const approvalTool = str(row?.approval_tool);
      const facts: TaskStatusFacts = {
        taskState: input.state as TaskState,
        stage: input.stage,
        pauseKind: input.pauseKind,
        ...(input.wait ? { wait: input.wait } : {}),
        ...(row?.approval_ts ? { approval: { ...(approvalTool ? { tool: approvalTool } : {}), requestedAt: row.approval_ts } } : {}),
        ...(activity ? { activity } : {}),
        ...(input.queueAhead !== undefined ? { queueAhead: input.queueAhead } : {}),
        assistantLabels: labels,
      };
      out.set(input.id, redactStatus(deriveStatus(facts)));
    }
    return out;
  }

  /** One task's status, or undefined without a stage. */
  of(input: TaskStatusInput): TaskStatus | undefined {
    return this.statuses([input], input.id).get(input.id);
  }
}
