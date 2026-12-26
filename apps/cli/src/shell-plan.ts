import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  classifyTask, effortLevelFor, isOperatorProposal, sizeOf, type OperatorProposal, type TaskIntent,
} from "@agent-plane/core";
import { decomposePrompt, phaseIntent } from "../../api/src/modules/operator-decomposition.js";
import { replayJointRoute, type JointRouteInput } from "../../api/src/modules/operator-joint-routing.js";
import { previewPromptPlan, type PlannerInput } from "../../api/src/modules/operator-planner.js";

type Assistant = JointRouteInput["assistants"][number];
export interface PlanSnapshot extends Pick<JointRouteInput, "workspace" | "runAs" | "policyRevision" |
  "inventory" | "observations" | "suite" | "trials" | "proposals"> {
  observedAt: string;
  repo: string;
  repoPathAllowed: boolean;
  cooldowns: [string, string][];
  assistants: (Omit<Assistant, "modelFailures"> & { modelFailures?: [string, string][] })[];
  remainingUsd: number | "uncapped" | null;
}
interface Context {
  repo?: string;
  lane: "plane" | "agent";
  directory?: string;
  workspace?: string;
}

function read(directory: string, file: string) {
  const path = join(directory, file);
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 8 * 1024 * 1024) throw new Error();
  return JSON.parse(readFileSync(path, "utf8"));
}

function load(context: Context, now: number) {
  const { directory, workspace, repo, lane } = context;
  if (!directory && !workspace) return;
  if (!directory || !workspace || !repo || !lstatSync(directory).isDirectory()) throw new Error();
  const snapshot: PlanSnapshot = read(directory, "snapshot.json");
  const approvals: OperatorProposal[] = read(directory, "approvals.json");
  const age = now - Date.parse(snapshot.observedAt);
  if (snapshot.workspace !== workspace || snapshot.runAs !== lane || snapshot.repo !== repo ||
      !(age >= 0 && age < 300_000) || typeof snapshot.repoPathAllowed !== "boolean" ||
      !Array.isArray(snapshot.proposals) || !snapshot.proposals.every(isOperatorProposal) ||
      !Array.isArray(snapshot.cooldowns) || !Array.isArray(approvals) ||
      !approvals.every(p => isOperatorProposal(p) && p.state === "approved" && p.approvalRef) ||
      new Set(approvals.map(p => p.approvalRef)).size !== approvals.length ||
      !(snapshot.remainingUsd === null || snapshot.remainingUsd === "uncapped" ||
        (Number.isFinite(snapshot.remainingUsd) && snapshot.remainingUsd >= 0))) throw new Error();
  return { snapshot, ownerApprovals: new Map(approvals.map(p => [p.approvalRef!, p])) };
}

/** Trusted local replay only. No Plane client, history writes, task creation or dispatch. */
export function shellPlan(prompt: string, context: Context, now = Date.now()) {
  if (!prompt.trim() || prompt.length > 4096) return "Usage: /plan <request up to 4096 characters>";
  const source = load(context, now);
  const { summary, steps } = decomposePrompt(prompt);
  const lines = ["Shadow preview only. No tasks created."];
  const shadow: Record<string, PlannerInput["shadow"][string]> = {};
  const hints = new Map<string, string>();
  const evaluation = new Set<string>();
  for (const { id, goal } of [{ id: "single", goal: summary }, ...steps.map(s => ({ id: s.id, goal: phaseIntent(s.id, s.goal) }))]) {
    const intent: TaskIntent = { goal, profile: "auto", constraints: [],
      ...(context.repo ? { repository: { path: context.repo } } : {}) };
    const classification = classifyTask(intent);
    const level = effortLevelFor(intent.profile, classification, sizeOf(intent)).level;
    let hint = "model unavailable, suggested effort " + level;
    // The legacy classifier can label the whole request "review" solely
    // because it ends in a review. Never apply that approval to an edit.
    const edit = id === "single" ? steps.some(step => !step.readOnly) : id !== "review";
    if (edit && classification.taskKind !== "coding") {
      hint = "model withheld, task classification does not cover edits";
    } else if (source) {
      const s = source.snapshot;
      const result = replayJointRoute({
        ...s, nowMs: now, intent, ownerApprovals: source.ownerApprovals,
        proposals: s.proposals.filter(p => p.taskKind === classification.taskKind),
        remainingUsd: s.remainingUsd === "uncapped" ? undefined : s.remainingUsd,
        assistants: s.assistants.map(a => ({ ...a, modelFailures: new Map(a.modelFailures ?? []) })),
        request: { taskId: "shadow-" + id, repoPathAllowed: s.repoPathAllowed, cooldowns: new Map(s.cooldowns) },
      });
      shadow[id] = result;
      if (!result.proposed) hint += " (" + result.exclusions.length + " excluded)";
      if (result.futureCandidates.some(c => c.priority === "high")) evaluation.add(id);
    }
    hints.set(id, hint);
  }
  // No task-specific file ownership or historical prices can be inferred from shell prose.
  const plan = previewPromptPlan({ prompt, nowMs: now, workspace: context.workspace ?? "preview",
    runAs: context.lane, observations: source?.snapshot.observations ?? [], shadow, runs: [], tasks: [] });
  function choice(id: string, row: typeof plan.single) {
    const p = row.proposed;
    return p ? p.target.assistantId + "/" + p.target.selector + " · effort " + (p.effort ?? "provider default") : hints.get(id);
  }
  lines.push("single · " + choice("single", plan.single));
  for (const c of plan.children) {
    lines.push(c.id + (c.readOnly ? " (read-only)" : "") +
      (c.dependsOn.length ? " after " + c.dependsOn.join(", ") : "") + " · " + choice(c.id, c),
      "  " + c.goal, "  Check " + c.verification);
  }
  if (evaluation.size) lines.push("Future Fable evaluation priority high for " + [...evaluation].join(", "));
  if (!source) lines.push("No scoped snapshot supplied. Effort hints are unverified.");
  lines.push("Recommendation " + plan.recommendation + " · " + plan.reason + " · " + plan.decomposition);
  return lines.join("\n");
}
