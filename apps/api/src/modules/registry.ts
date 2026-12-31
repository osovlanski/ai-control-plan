import type { AgentAdapter, AssistantId, CapabilityManifest } from "@agent-plane/core";
import type { ClaudeLaunchProfile } from "@agent-plane/adapters";
import { agentLauncher, type ResolvedConfig } from "../config.js";
import type { Db } from "../db/index.js";
import { probeCapability, type CapabilityProbe } from "./capability-probe.js";
import { createAdapter } from "./runtime-catalog.js";

export interface AssistantRow {
  id: string;
  provider: string;
  tier: number;
  enabled: number;
  manifest: string | null;
  manifest_updated_at: string | null;
  /** Operator overlay (migration 051): `disabled`, or NULL for no operator opinion. Config `enabled` is separate. */
  operator_state: string | null;
  operator_state_at: string | null;
}

const ASSISTANT_COLUMNS = "SELECT id, provider, tier, enabled, manifest, manifest_updated_at, operator_state, operator_state_at FROM assistants";

/** The operator overlay as the API names it. There is no operator `enabled`: the overlay can only remove. */
export type OperatorState = "none" | "disabled";

/**
 * Assistant registry: seeds instances from workspace config, holds the
 * adapter for each, and caches capability manifests (synced on demand and
 * daily from Phase 3). Manifest diffs land in capability_changes.
 */
export class Registry {
  private adapters = new Map<string, AgentAdapter>();

  constructor(
    private db: Db,
    private config: ResolvedConfig,
    private capabilityProbe: CapabilityProbe = probeCapability,
  ) {}

  /** Seed assistants table + adapter instances from config. Call at boot. */
  init(): void {
    const upsert = this.db.prepare(
      `INSERT INTO assistants (id, provider, enabled) VALUES (?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET provider = excluded.provider, enabled = excluded.enabled`,
    );
    for (const [id, cfg] of Object.entries(this.config.assistants)) {
      this.adapters.set(
        id,
        createAdapter(id as AssistantId, cfg.provider, cfg.options ?? {}, {
          sessionInputEnabled: this.config.sessionInput.enabled,
          // server configs are checked by the CLI at launch; config only checks their shape
          providerProfile: this.config.execution.providerProfile as ClaudeLaunchProfile | undefined,
          agentLauncher: this.config.execution.agentUser ? agentLauncher(this.config.execution.agentUser) : undefined,
        }),
      );
      upsert.run(id, cfg.provider, cfg.enabled === false ? 0 : 1);
    }
    // Config removals: disable rows for assistants no longer configured.
    const known = Object.keys(this.config.assistants);
    this.db
      .prepare(`UPDATE assistants SET enabled = 0${known.length > 0 ? ` WHERE id NOT IN (${known.map(() => "?").join(",")})` : ""}`)
      .run(...known);
  }

  adapter(id: string): AgentAdapter {
    const adapter = this.adapters.get(id);
    if (!adapter) throw new Error(`Unknown assistant: ${id}`);
    return adapter;
  }

  list(): Array<AssistantRow & { manifestParsed: CapabilityManifest | null }> {
    const rows = this.db.prepare(`${ASSISTANT_COLUMNS} ORDER BY id`).all() as AssistantRow[];
    return rows.map((r) => this.parsed(r));
  }

  // CLI probes can stay identical across transport and lane changes. Withhold an
  // incompatible cached manifest even if the next probe fails. syncChanged then
  // re-describes the adapter without granting capabilities from configuration.
  private currentManifest(id: string, raw: string | null): CapabilityManifest | null {
    if (!raw) return null;
    const manifest = JSON.parse(raw) as CapabilityManifest;
    const cfg = this.config.assistants[id];
    if (cfg?.provider === "openai") {
      const profiled = cfg.options?.profiledCodex === true;
      const agent = profiled && cfg.options?.profiledCodexAgentUser === true && !!this.config.execution.agentUser;
      if (profiled !== (manifest.harness?.provisioningContractVersion === "codex-profile-v1") ||
          (profiled && manifest.harness?.usageAccounting !== "cumulative") ||
          agent !== (manifest.harness?.agentUser === true)) return null;
    }
    return manifest;
  }

  /** Attaches the parsed manifest. Throws on an unreadable manifest, so call it only for rows the caller needs. */
  parsed(r: AssistantRow): AssistantRow & { manifestParsed: CapabilityManifest | null } {
    return { ...r, manifestParsed: this.currentManifest(r.id, r.manifest) };
  }

  /**
   * One row as `list()` returns it, or `undefined` for an id the registry has never seen. Reads
   * and parses only that row: another assistant's unreadable cached manifest is not this one's.
   */
  get(id: string): (AssistantRow & { manifestParsed: CapabilityManifest | null }) | undefined {
    const row = this.db.prepare(`${ASSISTANT_COLUMNS} WHERE id = ?`).get(id) as AssistantRow | undefined;
    return row && this.parsed(row);
  }

  /**
   * Sets or clears the operator disable overlay (Agent Runtime Registry design §B.3). Idempotent:
   * a request for the state the row already has changes nothing and records nothing. A change
   * appends a `capability_changes` row `operator.state`. Only the overlay is written: config
   * `enabled`, options and manifests are untouched, so clearing the overlay can never enable what
   * config disables, and an in-flight session is never touched (the overlay affects routing only).
   * `undefined` for an unknown assistant.
   *
   * `row` is the assistant as this transaction left it. A caller that answers from it reports the
   * state it wrote, not whatever a concurrent writer committed a moment later.
   */
  setOperatorState(id: string, state: OperatorState, now: () => Date = () => new Date()): { changed: boolean; row: AssistantRow } | undefined {
    return this.db.transaction(() => {
      const before = this.db.prepare(`${ASSISTANT_COLUMNS} WHERE id = ?`).get(id) as AssistantRow | undefined;
      if (!before) return undefined;
      const current: OperatorState = before.operator_state === "disabled" ? "disabled" : "none";
      if (current === state) return { changed: false, row: before };
      const at = now().toISOString();
      this.db.prepare("UPDATE assistants SET operator_state = ?, operator_state_at = ? WHERE id = ?").run(state === "disabled" ? "disabled" : null, at, id);
      this.db
        .prepare("INSERT INTO capability_changes (assistant_id, field, old_value, new_value, source, observed_at) VALUES (?, 'operator.state', ?, ?, 'manual', ?)")
        .run(id, current, state, at);
      return { changed: true, row: this.db.prepare(`${ASSISTANT_COLUMNS} WHERE id = ?`).get(id) as AssistantRow };
    })();
  }

  private storedManifest(id: string): string | null {
    const row = this.db.prepare("SELECT manifest FROM assistants WHERE id = ?").get(id) as
      | { manifest: string | null }
      | undefined;
    return row?.manifest ?? null;
  }

  manifest(id: string): CapabilityManifest | null {
    return this.currentManifest(id, this.storedManifest(id));
  }

  /** Calls adapter.describe(), diffs against the cached manifest, records changes. */
  async sync(id: string): Promise<CapabilityManifest> {
    const adapter = this.adapter(id);
    const next = await adapter.describe();
    // Diff against the stored observation even when it is no longer routable.
    const raw = this.storedManifest(id);
    const prev = raw ? JSON.parse(raw) as CapabilityManifest : null;
    const now = new Date().toISOString();

    if (prev) {
      const insertChange = this.db.prepare(
        `INSERT INTO capability_changes (assistant_id, field, old_value, new_value, source, observed_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      for (const change of diffManifests(prev, next)) {
        insertChange.run(id, change.field, change.oldValue, change.newValue, next.evidence.source, now);
      }
    }

    this.db
      .prepare("UPDATE assistants SET manifest = ?, manifest_updated_at = ? WHERE id = ?")
      .run(JSON.stringify(next), now, id);
    return next;
  }

  async syncAll(): Promise<void> {
    for (const id of this.adapters.keys()) {
      try {
        await this.sync(id);
      } catch {
        // A failing probe must not block boot; the assistant simply has no manifest yet.
      }
    }
  }

  async syncChanged(id: string): Promise<{ changed: boolean; manifest: CapabilityManifest | null }> {
    const provider = this.config.assistants[id]?.provider;
    if (!provider) throw new Error(`Unknown assistant: ${id}`);
    const probe = await this.capabilityProbe(provider, this.config.assistants[id]?.options ?? {});
    const previous = this.db.prepare("SELECT fingerprint,details FROM capability_probes WHERE assistant_id=?").get(id) as { fingerprint: string; details: string } | undefined;
    const previousDetails = previous ? JSON.parse(previous.details) as Record<string, unknown> : undefined;
    // The probe sees the CLI, not this workspace's launch settings. An adapter's declared
    // capabilities depend on them too (`execution.agentUser` makes the Claude adapter declare
    // `harness.agentUser`), so a change there re-describes it. A row from before this field
    // reads as "not configured", so an unchanged workspace is not re-described.
    const agentConfigured = this.config.execution.agentUser !== undefined;
    const changed = !previous || previous.fingerprint !== probe.fingerprint || !this.manifest(id)
      || (previousDetails?.agentLauncher === true) !== agentConfigured;
    let manifest = this.manifest(id);
    if (changed) {
      // describe() IS the runtime probe and outranks anything scraped from local
      // config (evidence priority, review §3.4). The cheap probe only decides
      // WHETHER to re-describe; it must never author core manifest values, or a
      // config-file guess silently overrides the adapter's own answer — which
      // once marked env-authenticated assistants "auth missing" and made the
      // router filter them out entirely.
      manifest = await this.sync(id);
      manifest.providerDetail = { ...manifest.providerDetail, version: probe.version, configHash: probe.configHash };
      this.db.prepare("UPDATE assistants SET manifest=? WHERE id=?").run(JSON.stringify(manifest), id);
    }
    const now = new Date().toISOString();
    if (previousDetails) {
      // Only what the probe uniquely knows. Manifest-level changes (models,
      // auth, capabilities) are already diffed and recorded by sync().
      const insertChange = this.db.prepare("INSERT INTO capability_changes (assistant_id,field,old_value,new_value,source,observed_at) VALUES (?,?,?,?, 'runtime-probe',?)");
      for (const [field, value] of Object.entries({ "provider.version": probe.version, "provider.configHash": probe.configHash })) {
        const oldValue = field === "provider.configHash" ? previousDetails.configHash : previousDetails.version;
        if (String(oldValue ?? "") !== String(value)) insertChange.run(id, field, String(oldValue ?? ""), String(value), now);
      }
    }
    this.db.prepare(`INSERT INTO capability_probes (assistant_id,fingerprint,details,observed_at) VALUES (?,?,?,?)
      ON CONFLICT(assistant_id) DO UPDATE SET fingerprint=excluded.fingerprint,details=excluded.details,observed_at=excluded.observed_at`)
      .run(id, probe.fingerprint, JSON.stringify({ ...probe, agentLauncher: agentConfigured }), now);
    const insert = this.db.prepare("INSERT INTO quota_snapshots (assistant_id,window,used_percent,resets_at,source,observed_at) VALUES (?,?,?,?,?,?)");
    for (const limit of manifest?.core.limits ?? []) insert.run(id, limit.window, limit.usedPercent, limit.resetsAt ?? null, limit.source, limit.observedAt);
    return { changed, manifest };
  }

  /**
   * One unavailable provider must not block the others, but a permanently
   * failing probe must not be invisible either — failures are returned so the
   * caller can log them rather than swallowed here. `held` is asked before each
   * provider is probed; the rest keep their cached manifest.
   */
  async syncChangedAll(held: () => boolean = () => false): Promise<{ synced: number; failed: Array<{ id: string; error: string }> }> {
    const failed: Array<{ id: string; error: string }> = [];
    let synced = 0;
    for (const id of this.adapters.keys()) {
      if (held()) break;
      try {
        await this.syncChanged(id);
        synced += 1;
      } catch (err) {
        failed.push({ id, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return { synced, failed };
  }

  recentChanges(limit = 50): unknown[] {
    return this.db
      .prepare(
        "SELECT assistant_id, field, old_value, new_value, source, observed_at FROM capability_changes ORDER BY id DESC LIMIT ?",
      )
      .all(limit);
  }
}

/** Flat diff over the routing-relevant core fields (provider bag changes are cosmetic for now). */
function diffManifests(
  prev: CapabilityManifest,
  next: CapabilityManifest,
): Array<{ field: string; oldValue: string; newValue: string }> {
  const changes: Array<{ field: string; oldValue: string; newValue: string }> = [];
  const flatten = (m: CapabilityManifest): Record<string, string> => ({
    "core.models": m.core.models.map((x) => x.id).join(","),
    "core.canResume": String(m.core.canResume),
    "core.canMcp": String(m.core.canMcp),
    "core.supportsMidRunInput": String(m.core.supportsMidRunInput),
    "core.reportsUsage": String(m.core.reportsUsage),
    "core.reportsLimits": String(m.core.reportsLimits),
    "core.execution.shell": String(m.core.execution.shell),
    "core.execution.filesystem": String(m.core.execution.filesystem),
    "core.execution.web": m.core.execution.web,
    "core.auth.state": m.core.auth.state,
  });
  const a = flatten(prev);
  const b = flatten(next);
  for (const key of Object.keys(b)) {
    if (a[key] !== b[key]) changes.push({ field: key, oldValue: a[key] ?? "", newValue: b[key]! });
  }
  return changes;
}
