import { recheckSizeTable, SIZE_TABLE_CHECKS, SIZE_TABLES, TASK_SIZES, type SizeTableEvidence, type SizeTableRecheck } from "@agent-plane/core";
import type { ResolvedConfig } from "../config.js";
import type { Db } from "../db/index.js";
import { CATALOG_DENIAL, freshAccountCatalog } from "./account-catalog.js";
import type { Registry } from "./registry.js";
import { harnessIdOf } from "./router.js";

/**
 * Which model tables need a new check, from what this workspace already stores: the assistants' model lists,
 * the operator's own record of an account's list, and the runs. It asks no provider and writes nothing, and no
 * choice of a model reads it. A table that no enabled assistant uses is left out.
 */
export function sizeTableRechecks(deps: { db: Db; config: ResolvedConfig; registry: Registry; now: () => Date }): SizeTableRecheck[] {
  const now = deps.now();
  const byHarness = new Map<string, SizeTableEvidence[]>();
  for (const assistant of deps.registry.list()) {
    const manifest = assistant.manifestParsed;
    // OpenRouter runs on the Codex harness but sells other vendors' models: its list says nothing about this table.
    if (assistant.enabled !== 1 || assistant.operator_state === "disabled" || !manifest || manifest.provider === "openrouter") continue;
    const harness = harnessIdOf(manifest.provider, manifest);
    if (harness === undefined || !Object.hasOwn(SIZE_TABLES, harness)) continue;
    const account = (["plane", "agent"] as const).flatMap((lane) => freshAccountCatalog(deps.config, assistant.id, lane, now)?.models ?? []);
    const listed = account.length ? account : manifest.core.models.map((m) => m.id);
    const since = SIZE_TABLE_CHECKS[harness]!.on;
    const latest: SizeTableEvidence["latest"] = {};
    for (const size of TASK_SIZES) {
      const selector = SIZE_TABLES[harness]![size].model;
      const run = latestRun(deps.db, assistant.id, since, selector ?? manifest.core.models[0]?.id ?? null, selector === undefined);
      if (run) latest[size] = run.refused ? { refused: true } : { served: run.served! };
    }
    const served = (deps.db.prepare("SELECT DISTINCT model_resolved AS id FROM runs WHERE assistant_id = ? AND started_at >= ? AND model_resolved IS NOT NULL")
      .all(assistant.id, since) as Array<{ id: string }>).map((row) => row.id);
    byHarness.set(harness, [...(byHarness.get(harness) ?? []), { listed, accountList: account.length > 0, latest, served }]);
  }
  return [...byHarness].flatMap(([harness, evidence]) => recheckSizeTable(harness, evidence, now) ?? []);
}

/** The latest run since the check that asked for this model and says what came of it. A run that named no model asked for the default. */
function latestRun(db: Db, assistantId: string, since: string, selector: string | null, isDefault: boolean) {
  return db.prepare(`
    SELECT served, refused FROM (
      SELECT r.model_resolved AS served, r.started_at, r.rowid AS n,
             EXISTS (SELECT 1 FROM events e WHERE e.run_id = r.id AND ${CATALOG_DENIAL}) AS refused
        FROM runs r
       WHERE r.assistant_id = ? AND r.started_at >= ? AND (r.model_requested = ? OR (? AND r.model_requested IS NULL)))
     WHERE served IS NOT NULL OR refused
     ORDER BY started_at DESC, n DESC LIMIT 1`).get(assistantId, since, selector, isDefault ? 1 : 0) as { served: string | null; refused: number } | undefined;
}
