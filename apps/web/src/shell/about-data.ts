import type { Assistant, AssistantScore } from "../api.js";
import { missionState, type Mission } from "../board/execution.js";

/**
 * About V2 presentation derivations. Every figure here is a count or a ratio over what the plane
 * already served (the board read, `/api/scores`, `/api/scheduler/status`). Nothing is estimated,
 * and a value the plane did not report stays `null` so the page can say so instead of drawing 0.
 */

export type StateBucket = "needs-you" | "running" | "waiting" | "ready" | "completed" | "failed" | "other";

export const STATE_BUCKETS: ReadonlyArray<{ id: StateBucket; label: string }> = [
  { id: "needs-you", label: "Needs you" },
  { id: "running", label: "Running" },
  { id: "waiting", label: "Scheduler wait" },
  { id: "ready", label: "Not started" },
  { id: "completed", label: "Completed" },
  { id: "failed", label: "Failed" },
  { id: "other", label: "Cancelled or unknown" },
];

/** The bucket for one mission, read from the same effective state the Overview uses. */
export function stateBucket(task: Mission): StateBucket {
  const state = missionState(task);
  switch (state) {
    case "WAITING_INPUT": case "LIMIT_PAUSED": case "AWAITING_APPROVAL": return "needs-you";
    case "RUNNING": case "ROUTING": case "HANDING_OFF": return "running";
    case "WAITING_RESOURCE": return "waiting";
    case "CREATED": return "ready";
    case "COMPLETED": return "completed";
    case "FAILED": return "failed";
    default: return "other";
  }
}

export interface BucketCount { id: StateBucket; label: string; count: number }

/** Missions per state bucket, in display order. Empty buckets are kept so the legend is stable. */
export function stateBreakdown(tasks: Mission[]): BucketCount[] {
  const counts = new Map<StateBucket, number>();
  for (const task of tasks) counts.set(stateBucket(task), (counts.get(stateBucket(task)) ?? 0) + 1);
  return STATE_BUCKETS.map(b => ({ ...b, count: counts.get(b.id) ?? 0 }));
}

export interface DayColumn {
  /** Local calendar day, YYYY-MM-DD. */
  day: string;
  total: number;
  buckets: Record<StateBucket, number>;
}

const pad = (n: number) => String(n).padStart(2, "0");
const localDay = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/**
 * Missions created per local day over the last `days` days ending on `now`, each split by the
 * mission's CURRENT state (the board has no state history). Missions older than the window, or
 * with an unreadable creation time, are left out and counted in `outside`.
 */
export function createdPerDay(tasks: Mission[], now: Date, days = 14): { columns: DayColumn[]; outside: number } {
  const columns: DayColumn[] = [];
  const index = new Map<string, DayColumn>();
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
    const column: DayColumn = { day: localDay(d), total: 0, buckets: Object.fromEntries(STATE_BUCKETS.map(b => [b.id, 0])) as Record<StateBucket, number> };
    columns.push(column);
    index.set(column.day, column);
  }
  let outside = 0;
  for (const task of tasks) {
    const created = new Date(task.createdAt);
    const column = Number.isNaN(created.getTime()) ? undefined : index.get(localDay(created));
    if (!column) { outside++; continue; }
    column.total++;
    column.buckets[stateBucket(task)]++;
  }
  return { columns, outside };
}

export interface QuotaRow {
  assistantId: string;
  provider: string;
  enabled: boolean;
  auth: string | null;
  cooling: boolean;
  /** Provider-reported windows; empty when the adapter does not report limits. */
  windows: Array<{ window: string; usedPercent: number; resetsAt?: string }>;
}

/** One row per configured agent: its reported quota windows, sign-in state and cooldown. */
export function quotaRows(assistants: Assistant[], cooldowns: Array<{ assistantId: string; until: string }>, now: number): QuotaRow[] {
  return assistants.map(a => ({
    assistantId: a.id,
    provider: a.provider,
    enabled: a.enabled,
    auth: a.manifest?.core.auth.state ?? null,
    cooling: cooldowns.some(c => c.assistantId === a.id && Date.parse(c.until) > now),
    windows: (a.manifest?.core.limits ?? []).filter(l => Number.isFinite(l.usedPercent))
      .map(l => ({ ...l, usedPercent: Math.min(100, Math.max(0, l.usedPercent)) })),
  }));
}

export interface OutcomeRow {
  assistantId: string;
  runs: number;
  /** 0..1, or null when the telemetry has no reliability sample for this agent. */
  successRate: number | null;
  /** 0..1, or null when no run reported tests. */
  testPassRate: number | null;
  failovers: number;
  errors: number;
}

/** Routing telemetry rows, busiest agent first. A zero-sample agent reports no rate, not 0%. */
export function outcomeRows(scores: AssistantScore[]): OutcomeRow[] {
  return scores.map(s => ({
    assistantId: s.assistantId,
    runs: s.runs,
    successRate: s.runs > 0 && Number.isFinite(s.successRate) ? s.successRate : null,
    testPassRate: s.testPassRate !== undefined && Number.isFinite(s.testPassRate) ? s.testPassRate : null,
    failovers: s.failovers,
    errors: s.errors,
  })).sort((a, b) => b.runs - a.runs || a.assistantId.localeCompare(b.assistantId));
}

export const percent = (ratio: number) => `${Math.round(ratio * 100)}%`;

export type ScopeBucket = "implemented" | "gated" | "shadow" | "planned";

export const SCOPE_BUCKETS: ReadonlyArray<{ id: ScopeBucket; label: string }> = [
  { id: "implemented", label: "Implemented" },
  { id: "gated", label: "Opt-in or gated" },
  { id: "shadow", label: "Shadow" },
  { id: "planned", label: "Partial or planned" },
];

export interface ScopeArea { name: string; bucket: ScopeBucket; status: string; text: string }

/**
 * The Agentic OS scope as shipped in code, with its default. This is not the live configuration
 * of a workspace: routing records and agent capabilities say what a particular run can use.
 */
export const SCOPE: readonly ScopeArea[] = [
  { name: "Assistant runtimes", bucket: "implemented", status: "Implemented",
    text: "Claude Code, Codex, Cursor and Bedrock adapters share one execution interface; an OpenRouter model is opt-in. Each adapter declares its capabilities, and support differs by provider." },
  { name: "Explainable routing", bucket: "implemented", status: "Implemented",
    text: "Each route records the candidates, the filters that removed some of them and why the chosen assistant won." },
  { name: "Automatic model selection", bucket: "shadow", status: "Shadow by default · activation gated",
    text: "Model recommendations are advisory: a shadow recommendation does not change execution. Applying one needs explicit enablement and every evidence and review gate to pass. The served model is recorded separately when the provider reports it." },
  { name: "Composition", bucket: "gated", status: "Opt-in",
    text: "When enabled, the Composer selects supported assets from Cockpit, requests a context bundle and binds a per-run profile." },
  { name: "Agent plugins", bucket: "planned", status: "Partly implemented · broader support planned",
    text: "Compatible skills and stdio MCP servers can be attached per run. Plugin bundles, hooks, rules and composed subagents are not attachable yet. Installed is not the same as selected or invoked." },
  { name: "Installed agents", bucket: "gated", status: "Opt-in · runs on Claude Code",
    text: "Cockpit packages such as the DIY agent are installed, enabled and pinned by digest, and the Apps page lists them. A mission uses one only when the Composer selects it. Codex can run them only through an opt-in profiled transport after host acceptance." },
  { name: "Scheduling", bucket: "implemented", status: "Implemented",
    text: "Time, quota and dependency waits, recurring schedules and resource pools. The scheduler owns a parked mission and routes it again when it wakes. The Scheduled tab under Missions lists recurring missions." },
  { name: "Codex fallback", bucket: "implemented", status: "Implemented · conditional",
    text: "Codex can be a failover destination when configuration, triggers and eligibility allow. It is not a hard-coded backup: with no eligible assistant, work waits for a resource or for you." },
  { name: "Autopilot", bucket: "gated", status: "Implemented · host-gated",
    text: "Booked unattended windows on the host run backlog items within their limits, check them with acceptance runs and publish pull requests. Merging stays with you." },
  { name: "Verification", bucket: "implemented", status: "Implemented",
    text: "Checks pass, fail, are blocked or are skipped, and their evidence is kept. A finished provider run is not proof of correctness, and a skipped check is not a pass." },
  { name: "Memory", bucket: "shadow", status: "Shadow",
    text: "Cockpit owns durable memory. The plane federates context bundles, marks stale memory in shadow and raises write-back proposals that you accept in Cockpit." },
  { name: "Phone and MCP", bucket: "implemented", status: "Implemented · private link only",
    text: "An MCP connector lets a Claude client create, start and read missions. Remote web access is a private link with owner sign-in, and the web app can be installed on a phone. There is no public endpoint." },
  { name: "Notifications", bucket: "gated", status: "Opt-in",
    text: "A needs-you notifier can push an alert when a mission waits for a decision." },
  { name: "Deploy and recovery", bucket: "planned", status: "Partly implemented",
    text: "Backups, restore drills, a post-deploy check and a build stamp exist. Automatic deploys are designed, not running." },
  { name: "Economics dashboard", bucket: "planned", status: "Planned",
    text: "Per-mission usage and estimates exist. A workspace-wide cost and value dashboard is planned." },
  { name: "Automatic subtasks", bucket: "planned", status: "Planned",
    text: "Automatic decomposition into a subtask tree is planned. Task dependencies and compare or race runs exist; provider-internal subagents are separate from plane-managed subtasks." },
];

export function scopeSummary(areas: readonly ScopeArea[] = SCOPE): Array<{ id: ScopeBucket; label: string; count: number }> {
  return SCOPE_BUCKETS.map(b => ({ ...b, count: areas.filter(a => a.bucket === b.id).length }));
}
