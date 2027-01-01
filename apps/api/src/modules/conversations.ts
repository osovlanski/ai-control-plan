import { redactText, type EarlierConversation } from "@agent-plane/core";
import { speaksFirst } from "./chosen-run.js";
import type { Db } from "../db/index.js";

/**
 * conversation-v1 (API 2.42, migration 066). A conversation is a sequence of peer missions named by
 * its first mission: the root keeps `conversation_id` NULL and every follow-up points at it. Nothing
 * here starts, routes or approves anything; it resolves the thread, builds the digest the plane
 * stores on a new follow-up, and answers the two reads.
 */

/** How many earlier missions the digest describes, newest last. Older missions are counted, not quoted. */
export const DIGEST_MISSIONS = 5;
const DIGEST_MAX = 4000;
const GOAL_MAX = 300;
const SUMMARY_MAX = 600;
export const CONVERSATION_PAGE = 20;
export const CONVERSATION_PAGE_MAX = 100;
export const CONVERSATION_MISSIONS_MAX = 200;

/** Reads a stored digest back: what each shown mission asked and what its agent said last. */
export function earlierOf(digest: string | null | undefined): EarlierConversation | undefined {
  if (!digest) return undefined;
  const missions: Array<{ asked: string; said?: string; completed: boolean }> = [];
  for (const line of digest.split("\n")) {
    const state = /^- Mission \S+ · ([A-Z_]+)/.exec(line)?.[1];
    const last = missions.at(-1);
    if (state) missions.push({ asked: "", completed: state === "COMPLETED" });
    else if (last && line.startsWith("  Asked: ")) last.asked = line.slice(9);
    else if (last && line.startsWith("  Last agent message: ")) last.said = line.slice(22);
  }
  return { missions, whole: !/^\(\d+ earlier mission\(s\) not shown\)$/m.test(digest) && !/…$/m.test(digest) };
}

export class ConversationError extends Error {
  constructor(readonly status: number, readonly reason: string, message: string) { super(message); }
}

interface MissionRow {
  id: string;
  goal: string;
  state: string;
  branch: string | null;
  repo_path: string | null;
  parent_task_id: string | null;
  conversation_id: string | null;
  created_at: string;
  updated_at: string;
}

const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

export class ConversationService {
  constructor(private db: Db) {}

  /**
   * The conversation a new mission joins when its create names `conversationId`. Any mission in the
   * thread may be named; the answer is always the root's id. Refuses a subtask, which belongs to its
   * parent's decomposition, not to a chat.
   */
  resolve(conversationId: unknown): string {
    if (typeof conversationId !== "string" || !conversationId || conversationId.length > 128) {
      throw new ConversationError(400, "invalid_input", "conversationId must be a mission id");
    }
    const row = this.db.prepare("SELECT id, conversation_id, parent_task_id FROM tasks WHERE id = ?")
      .get(conversationId) as Pick<MissionRow, "id" | "conversation_id" | "parent_task_id"> | undefined;
    if (!row) throw new ConversationError(404, "conversation_not_found", "conversationId names no mission");
    if (row.parent_task_id !== null) {
      throw new ConversationError(409, "subtask_not_conversation", "a subtask belongs to its parent and cannot hold a conversation");
    }
    return row.conversation_id ?? row.id;
  }

  /** Root first, then follow-ups in creation order. */
  private missions(rootId: string, limit = CONVERSATION_MISSIONS_MAX): MissionRow[] {
    return this.db.prepare(
      `SELECT id, goal, state, branch, repo_path, parent_task_id, conversation_id, created_at, updated_at FROM tasks
       WHERE id = ? OR conversation_id = ? ORDER BY (conversation_id IS NOT NULL), created_at, rowid LIMIT ?`,
    ).all(rootId, rootId, limit) as MissionRow[];
  }

  /** The assistant whose result stands for the mission, or null when it never ran. */
  private lastAssistant(taskId: string): string | null {
    const row = this.db.prepare(`SELECT assistant_id FROM runs WHERE task_id = ? ORDER BY ${speaksFirst()} LIMIT 1`)
      .get(taskId) as { assistant_id: string } | undefined;
    return row?.assistant_id ?? null;
  }

  /**
   * That run's newest completed `plan_project` call as a card. The agent's own block may be
   * missing or broken, and a follow-up such as "save it" needs the plan.
   */
  private toolPlan(taskId: string): unknown {
    const row = this.db.prepare(
      `SELECT s.payload FROM events s JOIN events d ON d.run_id = s.run_id AND d.type = 'tool.completed'
         AND json_extract(d.payload, '$.toolUseId') = json_extract(s.payload, '$.toolUseId')
       WHERE s.run_id = (SELECT id FROM runs WHERE task_id = ? ORDER BY ${speaksFirst()} LIMIT 1)
         AND s.type = 'tool.started' AND json_extract(s.payload, '$.tool') = 'mcp__installed_diy_server__diy_plan_project'
         AND json_type(s.payload, '$.input.steps') = 'array' AND json_type(s.payload, '$.input.materials') = 'array'
       ORDER BY s.seq DESC LIMIT 1`,
    ).get(taskId) as { payload: string } | undefined;
    if (!row) return;
    const { title, steps, materials } = JSON.parse(row.payload).input;
    const totalCents = materials.reduce((sum: number, m: { quantity: number; unitCents: number }) => sum + m?.quantity * m?.unitCents, 0);
    if (typeof title !== "string" || !Number.isInteger(totalCents)) return;
    return { type: "project-plan", data: { title, steps, materials, currency: "USD", totalCents } };
  }

  /** The last message of the run that stands for the mission: the closest thing to its final summary. */
  private finalSummary(taskId: string): string | null {
    const row = this.db.prepare(
      `SELECT e.summary, e.payload FROM events e WHERE e.run_id = (SELECT id FROM runs WHERE task_id = ? ORDER BY ${speaksFirst()} LIMIT 1)
       AND e.type = 'message' AND e.summary IS NOT NULL AND e.summary != '' ORDER BY e.seq DESC LIMIT 1`,
    ).get(taskId) as { summary: string; payload: string | null } | undefined;
    // Preserve the bounded card in follow-up context. Never quote arbitrary transcript text.
    let card: unknown;
    if (row?.payload) {
      try {
        const text = JSON.parse(row.payload)?.text;
        if (typeof text === "string" && text.length <= 32768) {
          card = JSON.parse(/```project-plan\s+([\s\S]*?)```/.exec(text)?.[1] ?? text);
        }
      } catch { /* ordinary or broken text */ }
    }
    for (const candidate of [card, this.toolPlan(taskId)] as Array<{ type?: unknown; data?: { steps?: unknown; materials?: unknown } } | undefined>) {
      if (candidate?.type === "project-plan" && Array.isArray(candidate.data?.steps) && Array.isArray(candidate.data?.materials)) {
        const compact = oneLine(redactText(JSON.stringify(candidate)));
        if (compact.length <= 2400) return compact;
      }
    }
    return row ? cut(oneLine(redactText(row.summary)), SUMMARY_MAX) : null;
  }

  /**
   * The redacted digest a follow-up carries: goals, states, agents, branches and the agent's last
   * message for the newest few missions in the thread. Never a transcript and never a host path.
   */
  digest(rootId: string): string {
    const all = this.missions(rootId);
    const shown = all.slice(-DIGEST_MISSIONS);
    const lines = ["Earlier in this conversation (newest last):"];
    if (all.length > shown.length) lines.push(`(${all.length - shown.length} earlier mission(s) not shown)`);
    for (const m of shown) {
      const agent = this.lastAssistant(m.id);
      const summary = this.finalSummary(m.id);
      lines.push(`- Mission ${m.id} · ${m.state}${agent ? ` · ${agent}` : ""}${m.branch ? ` · branch ${m.branch}` : ""}`,
        `  Asked: ${cut(oneLine(redactText(m.goal)), GOAL_MAX)}`);
      if (summary) lines.push(`  Last agent message: ${summary}`);
    }
    return cut(lines.join("\n"), DIGEST_MAX);
  }

  /**
   * K11-style preference for a follow-up: the assistant of the newest earlier mission in the thread
   * that ran. Undefined for a root, a non-conversation task, or a thread where nothing ran yet.
   */
  previous(row: Pick<MissionRow, "id" | "conversation_id" | "created_at">): { conversationId: string; previousTaskId: string; previousAssistantId: string } | undefined {
    if (!row.conversation_id) return undefined;
    const prior = this.db.prepare(
      `SELECT r.task_id, r.assistant_id FROM runs r JOIN tasks t ON t.id = r.task_id
       WHERE (t.id = ? OR t.conversation_id = ?) AND t.id != ? AND t.created_at <= ?
       ORDER BY t.created_at DESC, t.rowid DESC, ${speaksFirst("r")} LIMIT 1`,
    ).get(row.conversation_id, row.conversation_id, row.id, row.created_at) as { task_id: string; assistant_id: string } | undefined;
    return prior ? { conversationId: row.conversation_id, previousTaskId: prior.task_id, previousAssistantId: prior.assistant_id } : undefined;
  }

  /** `GET /api/conversations`: threads with at least one follow-up, most recently active first. */
  list(options: { limit?: number; before?: string } = {}) {
    const limit = Math.min(Math.max(options.limit ?? CONVERSATION_PAGE, 1), CONVERSATION_PAGE_MAX);
    const rows = this.db.prepare(
      `SELECT root.id, root.goal, MAX(m.updated_at) AS last_activity, COUNT(m.id) + 1 AS missions
       FROM tasks root JOIN tasks m ON m.conversation_id = root.id
       GROUP BY root.id
       HAVING ? IS NULL OR MAX(m.updated_at) < ?
       ORDER BY last_activity DESC, root.id DESC LIMIT ?`,
    ).all(options.before ?? null, options.before ?? null, limit + 1) as Array<{ id: string; goal: string; last_activity: string; missions: number }>;
    const page = rows.slice(0, limit);
    return {
      conversations: page.map(r => ({ conversationId: r.id, title: cut(oneLine(r.goal), 120), missionCount: r.missions, lastActivityAt: r.last_activity })),
      next: rows.length > limit ? page.at(-1)!.last_activity : null,
    };
  }

  /** `GET /api/conversations/:id`: the thread's missions in order. Any member id answers for the thread. */
  get(conversationId: string) {
    const rootId = this.resolve(conversationId);
    const missions = this.missions(rootId);
    return {
      conversationId: rootId,
      missions: missions.map(m => ({
        taskId: m.id,
        goal: m.goal,
        state: m.state,
        assistantId: this.lastAssistant(m.id),
        createdAt: m.created_at,
        updatedAt: m.updated_at,
      })),
      truncated: missions.length >= CONVERSATION_MISSIONS_MAX,
    };
  }
}
