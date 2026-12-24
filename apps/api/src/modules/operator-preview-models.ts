import type { AssistantId, ModelRecommendation, TaskIntent } from "@agent-plane/core";
import type { ResolvedConfig } from "../config.js";
import type { Db } from "../db/index.js";
import type { ModelCatalogService } from "./model-catalog.js";
import { recommendModel } from "./model-selection.js";
import { QuotaProjection } from "./quota.js";
import type { Registry } from "./registry.js";
import { route, type RouteCandidate } from "./router.js";
import { conformanceBlock } from "./runtime-lifecycle.js";
import { TelemetryService } from "./telemetry.js";

export interface PreviewModelDeps {
  db: Db;
  config: ResolvedConfig;
  registry: Registry;
  catalog: ModelCatalogService;
  now: () => Date;
}

/**
 * The router's hard-filter verdict on each assistant for work that has no task yet: enabled, operator
 * state, conformance, manifest and quota. What needs a task is left out (see `previewRecommender`).
 */
export function standingCandidates(deps: Omit<PreviewModelDeps, "catalog">, profile: TaskIntent["profile"]) {
  const assistants = deps.registry.list();
  const projections = new QuotaProjection(deps.db, deps.now);
  const candidates: RouteCandidate[] = assistants.map((a) => {
    const conformanceBlocked = conformanceBlock(deps.db, deps.config, a);
    return {
      id: a.id as AssistantId,
      enabled: a.enabled === 1,
      ...(a.operator_state === "disabled" ? { operatorDisabled: true } : {}),
      ...(conformanceBlocked ? { conformanceBlocked } : {}),
      manifest: a.manifestParsed,
      policyFailures: [],
    };
  });
  return route({
    taskId: "operator-preview",
    profile,
    needsRepo: false,
    repoPathAllowed: true,
    cooldowns: new Map(),
    scores: new TelemetryService(deps.db).scores(),
    projections: new Map(assistants.map((a) => [a.id, projections.for(a.id, a.manifestParsed)])),
  }, candidates).candidates;
}

/** Recommends a model for one preview part, or answers undefined when K13 cannot run. */
export type PreviewRecommender = (intent: TaskIntent) => ModelRecommendation | undefined;

/**
 * K13 for a goal that is not a task yet (slice 2b). There is no task row, so this does not use
 * `routeInputs`. It runs the router's own `route()` over each assistant's standing facts: enabled,
 * operator state, conformance, manifest (auth, capabilities), quota projection and telemetry. The
 * resulting hard-filter verdict goes into `recommendModel`, so a model filter can never drift from
 * the router's.
 *
 * Left out, because they need a task: cooldowns (they are tied to a dispatch), the approval-mode and
 * account-catalog policy filters, the cost-routing budget, and a repository requirement. The answer
 * is therefore a shadow hint about which model fits each part. It is never a routing decision, and
 * it is never persisted.
 */
export function previewRecommender(deps: PreviewModelDeps): PreviewRecommender {
  return (intent) => {
    try {
      return recommendModel(
        { db: deps.db, config: deps.config, registry: deps.registry, catalog: deps.catalog, now: deps.now },
        intent,
        standingCandidates(deps, intent.profile),
      );
    } catch {
      // Model intelligence never fails a read (I-M3): no recommendation reads as no evidence.
      return undefined;
    }
  };
}
