/**
 * View helpers for the Agents app's runtime registry surface (Agent Runtime Registry PR 5).
 *
 * Presentation only. Readiness, its reasons and conformance state come from the plane as served;
 * nothing here recomputes them. The config snippet is text for the operator to paste: the browser
 * never writes configuration, and no route accepts one.
 */
import type { AssistantLifecycle, RuntimeCatalogEntry } from "../api.js";

/** Catalogue entries with no configured assistant of that provider, in catalogue order. */
export function unconfiguredRuntimes(catalog: readonly RuntimeCatalogEntry[], configuredProviders: readonly string[]): RuntimeCatalogEntry[] {
  const configured = new Set(configuredProviders);
  return catalog.filter((runtime) => !configured.has(runtime.provider));
}

/** An assistant id for the snippet that no configured assistant already uses. */
export function suggestedAssistantId(provider: string, takenIds: readonly string[]): string {
  const taken = new Set(takenIds);
  if (!taken.has(provider)) return provider;
  for (let n = 2; ; n += 1) if (!taken.has(`${provider}-${n}`)) return `${provider}-${n}`;
}

/**
 * The entry lines for one provider, indented to sit under an existing `assistants:` key. Options
 * are left to the operator: the catalogue projection carries none by contract, so none are guessed.
 */
export function configEntry(provider: string, takenIds: readonly string[]): string {
  return [
    `  ${suggestedAssistantId(provider, takenIds)}:`,
    `    provider: ${provider}`,
    "    enabled: true",
  ].join("\n");
}

/** The smallest workspace-config text the plane's config loader accepts for a provider, `assistants:` key included. */
export function configSnippet(provider: string, takenIds: readonly string[]): string {
  return `assistants:\n${configEntry(provider, takenIds)}`;
}

const INSTALLED_TEXT: Record<AssistantLifecycle["installed"]["state"], string> = {
  present: "installed",
  missing: "CLI did not run",
  "in-process": "in-process (no CLI)",
  unknown: "not probed yet",
};

export function installedText(installed: AssistantLifecycle["installed"]): string {
  const base = INSTALLED_TEXT[installed.state] ?? installed.state;
  return installed.state === "present" && installed.version ? `${base} · ${installed.version}` : base;
}

export function authText(auth: AssistantLifecycle["auth"]): string {
  return auth.source ? `${auth.state} · evidence: ${auth.source}` : `${auth.state} · no manifest yet`;
}

const CONFORMANCE_TEXT: Record<AssistantLifecycle["conformance"]["state"], string> = {
  pass: "passed",
  fail: "failed",
  stale: "stale: no result for the CLI and descriptor version observed now",
  "not-run": "not tested",
};

export function conformanceText(conformance: AssistantLifecycle["conformance"]): string {
  const parts = [CONFORMANCE_TEXT[conformance.state] ?? conformance.state];
  if (conformance.cliVersion) parts.push(`for CLI ${conformance.cliVersion}`);
  parts.push(`descriptor v${conformance.descriptorVersion}`);
  parts.push(conformance.required ? "required before routing" : "not required for routing");
  return parts.join(" · ");
}

export function enablementText(enablement: AssistantLifecycle["enablement"]): string {
  const config = enablement.config ? "config enabled" : "config disabled";
  const operator = enablement.operator === "disabled" ? "disabled by operator" : "no operator override";
  return `${config} · ${operator}`;
}

/** Tone for a check or result status, matching the existing ok/warn/danger tokens. */
export function statusTone(status: string): "ok" | "warn" | "danger" | "muted" {
  if (status === "pass") return "ok";
  if (status === "fail" || status === "unavailable") return "danger";
  if (status === "not-run" || status === "stale") return "warn";
  return "muted";
}

/** The collapsed Agents row's standing chip. Words and tone come from the served lifecycle only. */
export function agentStanding(lifecycle: AssistantLifecycle | undefined, configEnabled: boolean): { label: string; tone: "ok" | "warn" | "danger" | "muted" } {
  if (!lifecycle) return configEnabled ? { label: "Enabled", tone: "muted" } : { label: "Disabled", tone: "warn" };
  if (!lifecycle.enablement.effective) return { label: "Disabled", tone: "warn" };
  return lifecycle.readiness.ready ? { label: "Ready", tone: "ok" } : { label: "Not ready", tone: "danger" };
}

/** An active cooldown wins over Ready: routing skips that runtime, so a green "Ready" would mislead. */
export function shownStanding(standing: ReturnType<typeof agentStanding>, coolingDown: boolean): ReturnType<typeof agentStanding> {
  return coolingDown && standing.label === "Ready" ? { label: "Cooling down", tone: "warn" } : standing;
}

export type Chip = { label: string; tone: "ok" | "warn" | "danger" | "muted"; title?: string };

/** What `/api/scheduler/status` says about the idle quota probe, for one runtime. `read: false` means the read failed. */
export type QuotaProbeEvidence = {
  read: boolean;
  probesEnabled: boolean;
  probe?: { outcome: "ok" | "unavailable" | "unauthorized" | "unsupported"; ageMs: number; detail?: string };
};

/** The probe evidence for one assistant from the shared scheduler read; `null` scheduler is a failed read. */
export function probeEvidence(
  scheduler: { probesEnabled: boolean; probes: ReadonlyArray<{ assistantId: string; outcome: "ok" | "unavailable" | "unauthorized" | "unsupported"; ageMs: number; detail?: string }> } | null,
  assistantId: string,
): QuotaProbeEvidence {
  if (!scheduler) return { read: false, probesEnabled: false };
  const row = scheduler.probes.find((p) => p.assistantId === assistantId);
  return { read: true, probesEnabled: scheduler.probesEnabled, ...(row ? { probe: { outcome: row.outcome, ageMs: row.ageMs, ...(row.detail ? { detail: row.detail } : {}) } } : {}) };
}

function ageText(ageMs: number): string {
  const minutes = Math.round(ageMs / 60_000);
  if (minutes < 1) return "under a minute ago";
  if (minutes < 120) return `${minutes} min ago`;
  return `${Math.round(minutes / 60)} h ago`;
}

/**
 * Why nobody knows what an agent has left: it has no probe, the probe is switched off, or it is on but has no usable
 * reading yet. Said in words beside the frosted vessel, so that a missing level is never read as an empty one.
 */
export function noReadingText(reportsLimits: boolean, probe: QuotaProbeEvidence | undefined): string {
  const noProbe = "It does not report its limits. You find out only when a mission stops on one.";
  if (!reportsLimits) return noProbe;
  if (!probe?.read) return "The scheduler could not be read, so nobody knows whether its limits are checked.";
  if (!probe.probesEnabled) return "The quota check is switched off. Set scheduler.quotaProbe to true in config to read its limits.";
  const row = probe.probe;
  if (!row) return "The quota check is on, but it has not tried this agent yet.";
  if (row.outcome === "unsupported") return noProbe;
  const when = ageText(row.ageMs);
  const detail = row.detail ? ` (${row.detail})` : "";
  if (row.outcome === "ok") return `The last quota check worked ${when} but returned no limits${detail}.`;
  return `The last quota check, ${when}, ended ${row.outcome}${detail}.`;
}

/**
 * Whether a Provider Lab candidate model is one a configured runtime serves. `null` models means the
 * assistant list could not be read, so the answer is unknown rather than "not configured".
 */
export function labCandidateStanding(model: string, configuredModels: ReadonlySet<string> | null): Chip {
  if (!configuredModels) return { label: "Configured runtime unknown", tone: "muted" };
  if (configuredModels.has(model)) return { label: "Served by a configured runtime", tone: "muted" };
  return { label: "Lab evidence. Not a configured runtime", tone: "warn" };
}
