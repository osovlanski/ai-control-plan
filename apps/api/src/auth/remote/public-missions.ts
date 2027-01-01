import {
  PUBLIC_MISSION_LIST_LIMIT, type PublicMissionDetail, type PublicMissionRouting,
  type PublicMissionSummary, type PublicMissionVerification,
} from "@agent-plane/core/public-mission-reads";
import type { ResolvedConfig } from "../../config.js";
import type { Db } from "../../db/index.js";
import { speaksFirst } from "../../modules/chosen-run.js";
import type { TaskRow } from "../../modules/tasks.js";

type MissionRow = Pick<TaskRow, "id" | "state" | "created_at" | "updated_at" | "repo_path">;

export function publicMissions(db: Db, config: ResolvedConfig) {
  // Exact aliases are the only publication scope. No prefix matching, even for a child path.
  const aliases = () => {
    const byPath = new Map<string, string>();
    for (const [alias, path] of Object.entries(config.mcp.repos).sort(([a], [b]) => a.localeCompare(b))) {
      if (config.repoAllowlist.includes(path) && !byPath.has(path)) byPath.set(path, alias);
    }
    return byPath;
  };
  const projection = (task: MissionRow, repository: string): PublicMissionSummary => ({
    id: task.id, repository, state: task.state, createdAt: task.created_at, updatedAt: task.updated_at,
  });
  const find = (id: string) => {
    const task = db.prepare("SELECT id, state, created_at, updated_at, repo_path FROM tasks WHERE id = ?").get(id) as MissionRow | undefined;
    const repository = task?.repo_path && aliases().get(task.repo_path);
    return task && repository ? projection(task, repository) : undefined;
  };

  // A session must belong to the task, its accepted request, the DB's workspace and
  // the published repository. The common Git directory covers a normal checkout;
  // an observed checkout also covers an aliased linked worktree.
  const memberSessions = `
    FROM runs r
    JOIN execution_requests er ON er.id = r.execution_request_id AND er.task_id = r.task_id
    JOIN workspace_identities w ON w.singleton = 1 AND w.id = er.workspace_id
    JOIN repository_identities repo ON repo.id = er.repository_id AND repo.workspace_id = w.id
    JOIN tasks t ON t.id = r.task_id
    WHERE r.id GLOB 'es_*' AND (
      repo.canonical_git_dir = t.repo_path || '/.git'
      OR EXISTS (SELECT 1 FROM worktree_identities wt
                  WHERE wt.repository_id = repo.id AND wt.canonical_toplevel = t.repo_path)
    )`;

  return {
    list(): PublicMissionSummary[] {
      const byPath = aliases();
      return (db.prepare(`
        SELECT id, state, created_at, updated_at, repo_path FROM tasks
        WHERE repo_path IN (SELECT value FROM json_each(?))
        ORDER BY created_at DESC, id DESC LIMIT ?
      `).all(JSON.stringify([...byPath.keys()]), PUBLIC_MISSION_LIST_LIMIT) as MissionRow[])
        .map((task) => projection(task, byPath.get(task.repo_path!)!));
    },
    task(id: string, canVerify: boolean): PublicMissionDetail | undefined {
      const task = find(id);
      if (!task) return undefined;
      const session = canVerify ? db.prepare(`
        SELECT r.id ${memberSessions} AND t.id = ?
        ORDER BY ${speaksFirst("r")} LIMIT 1
      `).get(id) as { id: string } | undefined : undefined;
      return { ...task, verificationSessionId: session?.id ?? null };
    },
    routing(id: string): PublicMissionRouting | undefined {
      if (!find(id)) return undefined;
      const decision = db.prepare(`
        SELECT at, chosen_assistant_id IS NOT NULL AS selected,
          CASE
            WHEN rule = 'user-override' THEN 'user-override'
            WHEN rule = 'no-eligible-candidate' THEN 'no-eligible-candidate'
            WHEN rule LIKE 'prefer-same:%' THEN 'prefer-same'
            WHEN rule LIKE 'preserve-quota:%' THEN 'preserve-quota'
            WHEN rule LIKE 'fastest:%' THEN 'fastest'
            WHEN rule LIKE 'best-quality:%' THEN 'best-quality'
            WHEN rule LIKE 'lowest-tokens:%' THEN 'lowest-tokens'
            WHEN rule LIKE 'lowest estimated USD per task (%' THEN 'lowest-cost'
            WHEN rule LIKE 'auto:%' THEN 'auto'
            ELSE 'other'
          END AS rule
        FROM (
          SELECT at, chosen_assistant_id,
            CASE WHEN json_valid(explanation) THEN json_extract(explanation, '$.ruleFired') END AS rule
          FROM routing_decisions WHERE task_id = ? ORDER BY id DESC LIMIT 1
        )
      `).get(id) as { at: string; selected: number; rule: NonNullable<PublicMissionRouting["decision"]>["rule"] } | undefined;
      return { taskId: id, decision: decision ? { ...decision, selected: decision.selected === 1 } : null };
    },
    verification(id: string): PublicMissionVerification | undefined {
      const member = db.prepare(`SELECT t.id AS taskId ${memberSessions} AND r.id = ?`).get(id) as { taskId: string } | undefined;
      if (!member || !find(member.taskId)) return undefined;
      const result = db.prepare(`
        SELECT vr.state, json_type(vr.evaluation, '$.passed') AS passed
        FROM verification_runs vr
        JOIN verification_plan_revisions p ON p.id = vr.plan_revision_id
          AND p.session_id = vr.session_id AND p.execution_request_id = vr.execution_request_id
        JOIN runs r ON r.id = vr.session_id AND r.execution_request_id = vr.execution_request_id
        WHERE r.id = ?
        ORDER BY p.revision DESC LIMIT 1
      `).get(id) as { state: NonNullable<PublicMissionVerification["result"]>["state"]; passed: string | null } | undefined;
      return { sessionId: id, taskId: member.taskId, result: result ? {
        state: result.state, passed: result.passed === "true" ? true : result.passed === "false" ? false : null,
      } : null };
    },
  };
}
