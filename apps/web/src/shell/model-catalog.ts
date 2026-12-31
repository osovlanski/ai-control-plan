import type { CatalogModel, ClearTaskStatus, SizeTableRecheck } from "../api.js";
import { RUNTIMES } from "./app-reach.js";

/** What the model table shows of `GET /api/models`. It groups and formats served facts; it never ranks a model. */
type Prior = NonNullable<CatalogModel["benchmarkPriors"]>[number];
type Price = CatalogModel["pricing"][number];
export type Score = Prior["dimension"];

const CLAUDE_ID = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-(\d{4})(\d{2})(\d{2}))?$/;
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];

export function modelName(model: Pick<CatalogModel, "modelId" | "provider" | "displayName">): string {
  const match = CLAUDE_ID.exec(model.modelId);
  if (!match) return model.displayName?.value ?? (model.modelId === "default" ? `${model.provider} default` : model.modelId);
  const [, family, major, minor, year, month, day] = match;
  return `Claude ${family![0]!.toUpperCase()}${family!.slice(1)} ${major}${minor ? `.${minor}` : ""}${year ? ` (${year}-${month}-${day})` : ""}`;
}

function release(model: CatalogModel): { family: string; version: number } | null {
  const match = CLAUDE_ID.exec(model.modelId);
  return match && { family: `${model.provider}:${match[1]}`, version: Number(match[2]) * 100 + Number(match[3] ?? 0) };
}

/**
 * The newest release of each Claude family, plus anything an agent lists or this workspace ran lately. The rest is
 * `earlier`. A model whose name carries no known version is never called earlier. Order is the plane's own.
 */
export function splitCatalog(models: CatalogModel[]): { current: CatalogModel[]; earlier: CatalogModel[] } {
  const newest = new Map<string, number>();
  for (const model of models) {
    const r = release(model);
    if (r) newest.set(r.family, Math.max(newest.get(r.family) ?? 0, r.version));
  }
  const isCurrent = (model: CatalogModel) => {
    const r = release(model);
    return !r || r.version === newest.get(r.family) || model.availableVia.length > 0
      || (model.status === "available" && model.freshness !== "expired");
  };
  return { current: models.filter(isCurrent), earlier: models.filter((model) => !isCurrent(model)) };
}

export function latestPrice(model: CatalogModel): Price | undefined {
  return [...model.pricing].sort((a, b) => b.provenance.observedAt.localeCompare(a.provenance.observedAt) || b.pricingVersion.localeCompare(a.pricingVersion))[0];
}

export function priceText(price: Price): string {
  const digits = (value: number) => Number.isInteger(value) ? String(value) : value.toFixed(Math.max(2, String(value).split(".")[1]?.length ?? 0));
  const amount = (value: number) => price.currency === "USD" ? `$${digits(value)}` : `${digits(value)} ${price.currency}`;
  return `${amount(price.inputPerMtok)} / ${amount(price.outputPerMtok)}`;
}

/** Scores of one kind that have not expired, all from the benchmark read last: two benchmarks never share a range. */
export function currentScores(model: CatalogModel, score: Score): Prior[] {
  const usable = (model.benchmarkPriors ?? []).filter((p) => p.dimension === score && p.freshness !== "expired");
  const last = usable.reduce<Prior | undefined>((a, b) => (a && a.provenance.observedAt >= b.provenance.observedAt ? a : b), undefined);
  return usable.filter((p) => p.raw.metric === last?.raw.metric && p.provenance.source === last.provenance.source);
}

export function scoreText(priors: Prior[]): string | null {
  if (!priors.length) return null;
  const values = priors.map((p) => Math.round(p.raw.value));
  const low = Math.min(...values);
  const high = Math.max(...values);
  return `${low === high ? low : `${low}–${high}`}${priors[0]!.raw.unit === "percent-of-tasks" ? "%" : ""}`;
}

const effortOf = (prior: Prior) => /(?:^|[;\s])effort=(\w+)/.exec(prior.provenance.benchmark?.configuration ?? "")?.[1] ?? "not stated";

/** The same scores by the effort each was measured at, lowest effort first. */
export function scoresByEffort(model: CatalogModel): Array<{ effort: string } & Record<Score, string | null>> {
  const scores = { general: currentScores(model, "general"), coding: currentScores(model, "coding"), speed: currentScores(model, "speed") };
  const rank = (effort: string) => EFFORTS.includes(effort) ? EFFORTS.indexOf(effort) : EFFORTS.length;
  const efforts = [...new Set(Object.values(scores).flat().map(effortOf))].sort((a, b) => rank(a) - rank(b));
  const at = (effort: string, score: Score) => scoreText(scores[score].filter((p) => effortOf(p) === effort));
  return efforts.map((effort) => ({ effort, general: at(effort, "general"), coding: at(effort, "coding"), speed: at(effort, "speed") }));
}

/** Every publisher credited by a score in the catalog, once each. */
export function scoreCredits(models: CatalogModel[]): string[] {
  return [...new Set(models.flatMap((m) => m.benchmarkPriors ?? []).flatMap((p) => p.provenance.attribution ?? []))];
}

/** The clear-task rule in one line, for as long as it is on or has run something. Null when there is nothing to say. */
export function clearTaskNote(status: ClearTaskStatus | undefined): string | null {
  if (!status || (!status.on && status.first.missions === 0)) return null;
  return trialNote(status, "clear");
}

/** The same line for normal tasks in a project with checks (API 2.86). */
export function checkedTaskNote(status: ClearTaskStatus | undefined): string | null {
  return status?.withChecks ? trialNote({ ...status.withChecks, held: status.held }, "normal") : null;
}

function trialNote(status: Pick<ClearTaskStatus, "on" | "held" | "stopped" | "first" | "later">, kind: "clear" | "normal"): string {
  const { first, later } = status;
  const tried = `${first.movedUp} of the first ${first.missions} needed Opus`;
  const state = status.stopped ? `Stopped by itself: ${tried}. New ${kind} tasks run on the usual model.`
    : !status.on ? `Off. ${tried}.`
    : status.held ? `On, but it chooses nothing: ${status.held === "effort-not-applied" ? "models.selection.applyEffort" : "the scheduler"} is off.`
    : first.missions === 0 ? "On: Sonnet tries first. No task yet." : `On: Sonnet tries first. ${tried}.`;
  return [state, first.missions ? `Codex reviewed ${first.withCodexReview} of them.` : "", later.missions ? `Later: ${later.movedUp} of ${later.missions}.` : ""].filter(Boolean).join(" ");
}

type SizeRow = SizeTableRecheck["rows"][number];
const UNKNOWN: Record<SizeRow["unknown"][number], string> = {
  "served-model": "which model it really ran on", "newer-version": "whether a newer version is out", "still-offered": "whether the model is still offered",
};

/** Why a row needs a new check, in words, or what is not known about it. The plane decides both. */
export function sizeRowNote(row: SizeRow): string {
  const why = row.recheck.map(({ reason, model }) => ({
    "served-model-changed": `It now runs ${model}.`,
    "newer-version-offered": `${model} is out.`,
    "model-gone": "The model is no longer offered.",
    "check-too-old": "That check is over 60 days old.",
  })[reason]);
  const unknown = row.unknown.map((fact) => UNKNOWN[fact]);
  return [...why, unknown.length ? `Unknown: ${unknown.join(", ")}.` : ""].filter(Boolean).join(" ") || "Nothing changed.";
}

/** Every row of every table, the ones that need a new check first. */
export function sizeRows(tables: SizeTableRecheck[]) {
  return tables.flatMap(({ harness, checkedOn, rows }) => rows.map((row) => ({
    key: `${harness}:${row.size}`, name: `${RUNTIMES[harness] ?? harness}, ${row.size} tasks`, checkedModel: row.checkedModel, checkedOn,
    recheck: row.recheck.length > 0, note: sizeRowNote(row),
  }))).sort((a, b) => Number(b.recheck) - Number(a.recheck));
}
