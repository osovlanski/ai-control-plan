import { lstatSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import Database from "better-sqlite3";
import {
  classifyTask, isOperatorProposal, jcs, type AssistantId, type OperatorProposal, type RoutingExplanation, type TaskIntent,
} from "@agent-plane/core";
import { replayJointRoute, type JointRouteInput } from "./operator-joint-routing.js";
import type { RouteCandidate } from "./router.js";

export interface PlaneScope {
  workspace: string;
  task: string;
  run: string;
  lane: "plane" | "agent";
}

export type PlaneEvidence = Pick<JointRouteInput,
  "inventory" | "observations" | "suite" | "trials" | "proposals" | "policyRevision"> & {
    scope: PlaneScope;
    remainingUsd: number | "uncapped" | null;
    preferLowerCost: boolean;
  };

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Invalid or unbound Plane snapshot");
}

interface RunRow {
  assistant: AssistantId;
  requested: string | null;
  resolved: string | null;
  effort: string | null;
  effortSource: string | null;
  runtime: string | null;
  intent: string;
  taskKind: string | null;
  decision: number | null;
  binding: string;
  explanation: string | null;
}

// A nearby routing decision may be a preview or belong to another attempt.
// Only a recorded session -> attempt -> decision link can admit a comparison.
function snapshot(db: Database.Database, scope: PlaneScope) {
  const row = db.prepare(`
    SELECT r.assistant_id assistant, r.model_requested requested, r.model_resolved resolved,
      r.effort_reported effort, r.effort_reported_source effortSource, r.harness_cli_version runtime,
      t.intent_json intent, t.task_kind taskKind, d.id decision, d.explanation,
      CASE
        WHEN d.id IS NOT NULL THEN 'bound'
        WHEN a.attempt_id IS NOT NULL AND a.routing_decision_id IS NULL THEN 'missing-decision'
        WHEN a.attempt_id IS NOT NULL THEN 'decision-mismatch'
        WHEN julianday(r.started_at) < julianday(m.applied_at) THEN 'before-migration-058'
        WHEN julianday(r.started_at) >= julianday(m.applied_at) THEN 'missing-attempt'
        ELSE 'unknown-attempt-era'
      END binding
    FROM runs r JOIN tasks t ON t.id = r.task_id
    JOIN workspace_identities w ON w.singleton = 1 AND w.id = ?
    LEFT JOIN schema_migrations m ON m.name = '058_execution_attempts.sql'
    LEFT JOIN execution_attempts a ON a.session_id = r.id
    LEFT JOIN routing_decisions d ON d.id = a.routing_decision_id AND d.task_id = t.id
      AND d.chosen_assistant_id = r.assistant_id AND a.assistant_id = r.assistant_id
      AND a.task_id = t.id AND a.run_as = coalesce(t.run_as, 'plane')
    WHERE t.id = ? AND r.id = ? AND coalesce(t.run_as, 'plane') = ? AND t.mode = 'single'
  `).get(scope.workspace, scope.task, scope.run, scope.lane) as RunRow | undefined;
  check(row);
  const { intent: rawIntent, taskKind, explanation, ...recorded } = row;
  const intent = JSON.parse(rawIntent) as TaskIntent;
  check(typeof intent.goal === "string" && Array.isArray(intent.constraints) &&
    intent.constraints.every(c => typeof c === "string") &&
    ["auto", "preserve-quota", "fastest", "best-quality", "lowest-tokens"].includes(intent.profile));
  check(taskKind === null || taskKind === classifyTask(intent).taskKind);
  for (const value of [row.assistant, row.requested, row.resolved, row.effort, row.effortSource, row.runtime]) {
    check(value === null || /^[a-zA-Z0-9][a-zA-Z0-9._:+/[\]-]{0,191}$/.test(value));
  }
  const candidates: RouteCandidate[] = [];
  if (explanation) {
    const route = JSON.parse(explanation) as RoutingExplanation;
    check(route.chosen === row.assistant && Array.isArray(route.candidates) &&
      route.candidates.some(c => c.assistantId === route.chosen && c.passedFilters === true));
    if (route.userOverride) {
      check(!intent.overrides?.assistantId || intent.overrides.assistantId === route.userOverride);
      intent.overrides = { ...intent.overrides, assistantId: route.userOverride };
    }
    const lookup = db.prepare("SELECT enabled, operator_state, provider, manifest FROM assistants WHERE id = ?");
    for (const c of route.candidates) {
      const a = lookup.get(c.assistantId) as {
        enabled: number; operator_state: string | null; provider: string; manifest: string | null;
      } | undefined;
      const manifest: RouteCandidate["manifest"] = a?.manifest ? JSON.parse(a.manifest) : null;
      check(!manifest || (manifest.provider === a?.provider && manifest.assistantId === c.assistantId));
      check(!manifest || ["ok", "expired", "missing", "unknown"].includes(manifest.core.auth.state));
      const accepted = c.passedFilters === true && Array.isArray(c.filterFailures) && !c.filterFailures.length &&
        (!c.quota || (Number.isFinite(c.quota.usedPercent) && c.quota.usedPercent < 100));
      candidates.push({
        id: c.assistantId, enabled: a?.enabled === 1, operatorDisabled: a?.operator_state === "disabled",
        manifest, policyFailures: accepted ? [] : ["recorded hard filter"],
        modelFailures: new Map(Object.keys(c.excludedModels ?? {}).map(id => [id, "recorded selector exclusion"])),
        cost: c.cost,
      });
    }
  }
  return { recorded, intent, candidates };
}

export function comparePlaneRun(file: string, scope: PlaneScope, evidence?: PlaneEvidence,
  approvals: OperatorProposal[] = [], nowMs = Date.now()) {
  check(lstatSync(file).isFile());
  const db = new Database(file, { readonly: true, fileMustExist: true });
  let data;
  try {
    db.pragma("query_only = ON");
    data = db.transaction(() => snapshot(db, scope))();
  } finally {
    db.close();
  }
  const { recorded, intent, candidates } = data;
  check(Array.isArray(approvals) && approvals.every(p => isOperatorProposal(p) && p.state === "approved" && p.approvalRef));
  const ownerApprovals = new Map(approvals.map(p => [p.approvalRef!, p]));
  check(ownerApprovals.size === approvals.length);
  if (evidence) {
    check(Array.isArray(evidence.inventory) && Array.isArray(evidence.observations) &&
      Array.isArray(evidence.trials) && Array.isArray(evidence.proposals));
    check(jcs(evidence.scope) === jcs(scope) && typeof evidence.preferLowerCost === "boolean" &&
      (evidence.remainingUsd === null || evidence.remainingUsd === "uncapped" ||
        (Number.isFinite(evidence.remainingUsd) && evidence.remainingUsd >= 0)));
  }
  const blockers: string[] = [];
  if (!candidates.length) blockers.push("no bound routing decision");
  if (!evidence) blockers.push("no evidence");
  if (!ownerApprovals.size) blockers.push("no owner approvals");
  // Empty proposal sets never score anything. Keep the family watchlist visible
  // without manufacturing a trial, a resolution, an approval or a selector.
  const batch = evidence ?? {
    policyRevision: "", inventory: [], observations: [], trials: [], proposals: [],
    suite: { fixtureId: "", suiteVersion: "", latencyScaleMs: 1 },
    remainingUsd: null, preferLowerCost: false,
  };
  const replay = replayJointRoute({
    workspace: scope.workspace, runAs: scope.lane, nowMs, intent, assistants: candidates,
    request: { taskId: scope.task, cooldowns: new Map(), repoPathAllowed: candidates.length > 0,
      preferLowerCost: batch.preferLowerCost },
    inventory: batch.inventory, observations: batch.observations, trials: batch.trials, proposals: batch.proposals,
    suite: batch.suite, policyRevision: batch.policyRevision, ownerApprovals,
    remainingUsd: batch.remainingUsd === "uncapped" ? undefined : batch.remainingUsd,
  });
  if (!replay.proposed && !blockers.length) blockers.push("no qualified proposal");
  // Keep assistant IDs and model choices, omit login revisions, account groups,
  // provider metadata, arbitrary filter strings and the original intent.
  function choice(c: Pick<NonNullable<typeof replay.proposed>, "target" | "effort" | "reasons">) {
    return { assistant: c.target.assistantId, selector: c.target.selector, effort: c.effort, reasons: c.reasons };
  }
  return {
    mode: replay.mode, taskKind: replay.taskKind, recorded, blockers,
    proposed: replay.proposed ? choice(replay.proposed) : null,
    alternatives: replay.alternatives.map(choice), exclusions: replay.exclusions.map(choice),
    futureCandidates: replay.futureCandidates,
  };
}

function json(path: string) {
  const stat = lstatSync(path);
  check(stat.isFile() && stat.size <= 16 * 1024 * 1024);
  return JSON.parse(readFileSync(path, "utf8"));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const str = { type: "string" } as const;
    const { values: { db, workspace, task, run, lane, evidence, approvals } } = parseArgs({
      options: { db: str, workspace: str, task: str, run: str, lane: str, evidence: str, approvals: str },
    });
    check(db && workspace && task && run && (lane === "agent" || lane === "plane"));
    const result = comparePlaneRun(db, { workspace, task, run, lane },
      evidence ? json(evidence) : undefined, approvals ? json(approvals) : []);
    console.log(JSON.stringify(result, null, 2));
  } catch {
    console.error("Cannot compare Plane run. Check snapshot, scope and evidence files.");
    process.exitCode = 1;
  }
}
