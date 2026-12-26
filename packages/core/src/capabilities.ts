import type { AssistantId } from "./ids.js";
import type { ContextCapability } from "./context.js";

export type TriState = "yes" | "no" | "unknown";

export type EvidenceSource = "runtime-probe" | "provider-api" | "local-config" | "manual";

/** Deterministic conflict resolution: higher wins (review §3.4 — no confidence numbers). */
export const EVIDENCE_PRIORITY: Record<EvidenceSource, number> = {
  "runtime-probe": 4,
  "provider-api": 3,
  "local-config": 2,
  manual: 1,
};

export interface ModelRef {
  id: string;
  displayName?: string;
}

export interface QuotaWindowState {
  window: string; // e.g. "5h", "weekly", "monthly-credit"
  usedPercent: number;
  resetsAt?: string;
  source: EvidenceSource;
  observedAt: string;
}

/**
 * Capability manifest returned by AgentAdapter.describe().
 * `core` is what the router reads — uniform across providers.
 * `provider` is a provider-shaped bag rendered only by the catalog UI.
 */
export interface CapabilityManifest {
  assistantId: AssistantId;
  provider: string; // "anthropic" | "openai" | "cursor" | "bedrock" | ...
  core: {
    models: ModelRef[];
    canResume: boolean;
    canMcp: boolean;
    supportsMidRunInput: boolean;
    reportsUsage: boolean;
    reportsLimits: boolean;
    execution: {
      shell: boolean;
      filesystem: boolean;
      web: TriState;
    };
    /**
     * What the adapter itself observed about a provider credential mechanism. `ok` only on a
     * verified signal. `unknown`: the runtime is installed but the adapter has no verified way to
     * tell whether it is signed in (Agent Runtime Registry PR 4). Anything but `ok` is ineligible
     * for routing (router.ts), so `unknown` fails closed.
     */
    auth: {
      state: "ok" | "expired" | "missing" | "unknown";
      account?: string;
    };
    /** Best-effort pre-routing quota view; refreshed continuously from run events. */
    limits?: QuotaWindowState[];
  };
  /**
   * Execution-harness capability declarations (execution-harness §6). Optional:
   * when absent the Harness assumes the least-capable defaults (accounting
   * "none", `toolGating` "none", `processIsolation` "none", `approvalRelay`
   * derived from `adapter.send`). A claim here is only honest once the adapter
   * conformance suite (§12) proves the callable behavior behind it — until then
   * Prepare rejects policies that would rely on it.
   */
  harness?: {
    usageAccounting: "delta" | "cumulative" | "none";
    /** Quantitative usage-reporting contract — required for bounded budget enforcement (§2). */
    usageReporting?: {
      cadence: "per-message" | { periodicMs: number };
      maxUnreportedTokens: number;
    };
    toolGating: "preventive" | "none";
    approvalRelay: boolean;
    /**
     * The provider exposes a queryable acknowledgement for a relayed approval, so
     * a `delivery_unknown` recovery can probe and settle it deterministically (§4).
     */
    approvalAckLookup?: boolean;
    /**
     * The conformance suite has proven that re-sending the SAME
     * `provider_request_id` answer is accepted-or-no-op for this adapter, so a
     * `delivery_unknown` recovery may safely re-deliver (§4).
     */
    approvalIdempotentRedelivery?: boolean;
    processIsolation: "os-sandbox" | "provider-sandbox" | "none";
    /**
     * P0-A2: the adapter can launch its provider as the agent Unix user through
     * the plane's wrapper (`RunSpec.runAs`). Absent or false: a request with
     * `policy.runAs: "agent"` is rejected at Prepare.
     */
    agentUser?: boolean;
    /**
     * API 2.48: the adapter honours `RunSpec.isolation: "review"`: a read-only run with no MCP
     * servers, apps, plugins, hooks or user configuration. Absent or false: a review is never routed
     * to it, and a request that asks for it is rejected at Prepare.
     */
    reviewIsolation?: boolean;
    /**
     * API 2.64: the adapter launches at `RunSpec.effort` when the plane also names the model, because its
     * levels mean something else on each model. Absent or false: the plane hands it no effort by task size.
     */
    modelEffort?: boolean;
    provisioningContractVersion?: string;
    /**
     * M3: what the adapter's provisioning lifecycle achieves (risk 1). Absent ⇒ `none`: the
     * adapter has no lifecycle and a composed run sees ambient config.
     */
    provisioning?: "full" | "partial" | "none";
  };
  /**
   * M14 context-observation tiers (kernel-services §4.3.1). Optional: absent ⇒
   * the Harness treats context occupancy as `unavailable` for this adapter and
   * never calls `observeContext`. A tier here represents ONLY proven provider
   * behaviour — `compact: "provider-command"` is not declared at K9.
   */
  context?: ContextCapability;
  /** Provider-specific detail: skills/plugins (Claude), sandbox (Codex), rules (Cursor), deployed agents (Bedrock). */
  providerDetail: Record<string, unknown>;
  evidence: {
    source: EvidenceSource;
    observedAt: string;
  };
}
