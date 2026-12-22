import type { Registry } from "./registry.js";
import type { EventRetention } from "./retention.js";
import type { ModelCatalogService } from "./model-catalog.js";
import type { RegistryFederation } from "./registry-federation.js";
import type { TaskAdmission } from "./task-admission.js";
export function msUntilDailyHour(hour: number, now = new Date()): number {
  const next = new Date(now); next.setHours(hour, 0, 0, 0);
  if (next <= now) next.setDate(next.getDate() + 1);
  return next.getTime() - now.getTime();
}
export interface JobLogger {
  error(detail: Record<string, unknown>, message: string): void;
}

/**
 * Daily capability sync + event retention + model-catalog refresh.
 *
 * Every failure is contained and the next run is always rescheduled: an
 * unguarded throw in a timer callback takes down the whole API process, and
 * skipping the reschedule would silently stop the daily job forever.
 *
 * The catalog refresh (K7 local sources + the K8 Artificial Analysis source)
 * runs here rather than in its own scheduler (§17). `ModelCatalogService.refresh`
 * already never throws and never blocks routing (I-M3); the guard is belt-and-braces.
 *
 * Agentic OS C2c-3: with `admission`, a run asks providers and catalog sources only in the workspace
 * generation it began in. Retention is local, and the registry sync only reads Cockpit on loopback.
 */
export function scheduleDailyJobs(
  hour: number,
  registry: Registry,
  retention: EventRetention,
  logger?: JobLogger,
  modelCatalog?: Pick<ModelCatalogService, "refresh">,
  registryFederation?: Pick<RegistryFederation, "sync">,
  admission?: Pick<TaskAdmission, "capture" | "holds" | "track">,
): () => void {
  let timer: ReturnType<typeof setTimeout>;
  let stopped = false;

  const runOnce = async () => {
    const ticket = admission?.capture();
    const held = () => !!admission && !admission.holds(ticket);
    try {
      const { failed } = await registry.syncChangedAll(held);
      for (const failure of failed) {
        logger?.error({ assistantId: failure.id, err: failure.error }, "daily capability sync failed");
      }
    } catch (err) {
      logger?.error({ err: String(err) }, "daily capability sync failed");
    }
    try {
      retention.archive();
    } catch (err) {
      logger?.error({ err: String(err) }, "daily event retention failed");
    }
    try {
      await modelCatalog?.refresh(held);
    } catch (err) {
      logger?.error({ err: String(err) }, "daily model catalog refresh failed");
    }
    try {
      // Failures are classified and logged inside sync(); this only guards a throw.
      await registryFederation?.sync();
    } catch (err) {
      logger?.error({ err: String(err) }, "daily registry sync failed");
    }
  };

  const schedule = () => {
    timer = setTimeout(() => {
      void (admission ? admission.track("daily job", runOnce) : runOnce()).finally(() => {
        if (!stopped) schedule();
      });
    }, msUntilDailyHour(hour));
    timer.unref();
  };
  schedule();
  return () => { stopped = true; clearTimeout(timer); };
}
