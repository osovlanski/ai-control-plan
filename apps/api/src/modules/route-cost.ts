import { quartiles, selectCohort, type RoutingCostEstimate, type TaskKind } from "@agent-plane/core";
import { hadCatalogDenial } from "./account-catalog.js";
import { TaskAccounting } from "./composer/accounting.js";
import { operatorTariff } from "./model-selection.js";
import type { RouteDeps } from "./router.js";
import { runHistory } from "./run-history.js";

export function estimateRoutingCosts(deps: RouteDeps, taskId: string, kind: TaskKind, now: Date, overrideCap?: number) {
  const policy = deps.config.models.costRouting;
  const accounting = new TaskAccounting({ ...deps, routingUsdOnly: true });
  const caps = [
    policy?.maxTaskUsd,
    deps.config.composer.enabled ? deps.config.composer.policy.budget.maxCostUsd : undefined,
    accounting.latestTaskCaps(taskId)?.max_cost_usd,
    overrideCap,
  ].filter((cap): cap is number => cap !== undefined);
  let remainingUsd: number | null | undefined;
  if (caps.length) {
    remainingUsd = Math.min(...caps);
    for (const run of accounting.runs(taskId)) {
      // A catalog rejection before inference spends no tokens. Any usage on that
      // run still has to be accounted for at its applicable tariff.
      if (run.tokens === 0 && !run.recordCount && run.cost.usd == null && hadCatalogDenial(deps.db, run.runId)) continue;
      const metered = deps.config.assistants[run.assistantId]?.accountKind === "api";
      if (!metered || run.cost.usd == null || !["estimated", "measured"].includes(run.cost.method)) {
        remainingUsd = null;
        break;
      }
      remainingUsd -= run.cost.usd;
    }
  }

  let history: ReturnType<typeof runHistory> | undefined;
  const estimate = (assistantId: string, provider: string, selector?: string): RoutingCostEstimate => {
    const assistant = deps.config.assistants[assistantId];
    if (assistant?.accountKind === "subscription") return { selector, reason: "Subscription uses quota; USD per task is unknown" };
    if (assistant?.accountKind !== "api") return { selector, reason: "Metered account kind is unknown" };
    if (!selector || selector === "default") return { selector, reason: "The serving model is unbound" };
    const price = operatorTariff(deps, assistantId, provider, selector);
    if (!price) return { selector, reason: "No fresh USD price applies to the serving provider, model and account" };

    history ??= runHistory(deps).filter(run => run.taskId !== taskId && run.taskKind === kind &&
      run.state === "ENDED_OK" && run.tokens !== null);
    const { runs } = selectCohort({
      assistantId, provider, model: selector, modelSource: "routing",
      effort: null, effortSource: "unknown", taskKind: kind,
    }, history.filter(run => run.provider === provider), now.toISOString());
    const input = quartiles(runs.map(run => run.tokens!.input));
    const output = quartiles(runs.map(run => run.tokens!.output));
    if (!input || !output) return { selector, reason: "No completed same-task-kind run has token usage evidence" };

    const usd = (inputTokens: number, outputTokens: number) =>
      (inputTokens * Math.max(price.inputPerMtok, price.cacheWritePerMtok ?? 0) + outputTokens * price.outputPerMtok) / 1_000_000;
    const typicalUsd = usd(input.typical, output.typical);
    const highUsd = usd(input.high, output.high);
    if (!Number.isFinite(typicalUsd) || !Number.isFinite(highUsd) || typicalUsd < 0 || highUsd < 0) {
      return { selector, reason: "The USD estimate is invalid" };
    }
    return { selector, estimate: { typicalUsd, highUsd, pricingVersion: price.pricingVersion, runIds: runs.map(run => run.runId) } };
  };
  return { estimate, remainingUsd };
}
