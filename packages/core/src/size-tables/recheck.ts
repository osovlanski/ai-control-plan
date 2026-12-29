import { SIZE_TABLE_CHECKS, SIZE_TABLES } from "./index.js";
import { TASK_SIZES, type TaskSizeName } from "./types.js";

/** A check older than this is looked at again. */
export const SIZE_TABLE_CHECK_DAYS = 60;

export type RecheckReason = "served-model-changed" | "newer-version-offered" | "model-gone" | "check-too-old";
/** What the model lists and the run records do not show. */
export type RecheckUnknown = "served-model" | "newer-version" | "still-offered";

export interface SizeRowRecheck {
  size: TaskSizeName;
  /** What the row names, or null where it keeps the assistant's default model. */
  selector: string | null;
  checkedModel: string;
  /** Empty when nothing asks for a new check. `model` is the one that was served or is offered instead. */
  recheck: Array<{ reason: RecheckReason; model?: string }>;
  unknown: RecheckUnknown[];
}
/** API 2.69. A notice for a person: nothing that chooses a model reads it, and a table changes only in a pull request. */
export interface SizeTableRecheck { harness: string; checkedOn: string; rows: SizeRowRecheck[] }

/** What one assistant on the table's harness shows. */
export interface SizeTableEvidence {
  /** The model ids it lists. */
  listed: readonly string[];
  /** Those ids are the account's whole list, so what is missing from it is not offered. */
  accountList: boolean;
  /**
   * For each row, its latest run since the check that asked for that row's model: what the provider said it
   * served, or that the account refused the model. Absent when no such run says either.
   */
  latest: Partial<Record<TaskSizeName, { served: string } | { refused: true }>>;
  /** Every model the provider said it served there since the check. */
  served: readonly string[];
}

/** The id without what is not the version: a release date at its end, and the long-context mark. */
const plainId = (id: string) => id.trim().toLowerCase().replace(/\[1m\]$/, "").replace(/-(?:\d{8}|\d{4}-\d{2}-\d{2})$/, "");
/** An id that carries its version. An alias, or a runtime that only answers "default", says nothing about it. */
const isExact = (id: string) => /\d/.test(plainId(id));

const VERSIONED = /^([a-z]+(?:-[a-z]+)*)-(\d{1,3})(?:[.-](\d{1,2}))?((?:-[a-z][a-z0-9]*)*)$/;
/** `claude-opus-5-6` and `gpt-6.2-sol`: the line is everything but the version. */
function lineOf(id: string): { line: string; version: number } | undefined {
  const match = VERSIONED.exec(plainId(id));
  return match ? { line: `${match[1]}*${match[4]}`, version: Number(match[2]) * 100 + Number(match[3] ?? 0) } : undefined;
}

function newerThan(checked: string, ids: readonly string[]): string | undefined {
  const own = lineOf(checked);
  if (!own) return undefined;
  return ids.map((id) => ({ id: plainId(id), at: lineOf(id) }))
    .filter(({ at }) => at?.line === own.line && at.version > own.version)
    .sort((a, b) => b.at!.version - a.at!.version)[0]?.id;
}

/**
 * Which rows of one harness's table need a person to check them again. It reads only what is given, asks no
 * provider, and says `unknown` where the evidence does not show a fact.
 */
export function recheckSizeTable(harness: string, evidence: readonly SizeTableEvidence[], today: Date): SizeTableRecheck | undefined {
  if (!Object.hasOwn(SIZE_TABLES, harness) || !Object.hasOwn(SIZE_TABLE_CHECKS, harness)) return undefined;
  const check = SIZE_TABLE_CHECKS[harness]!;
  const old = today.getTime() - Date.parse(`${check.on}T00:00:00Z`) > SIZE_TABLE_CHECK_DAYS * 86_400_000;
  // An assistant that lists only "default" names no model, so its list shows nothing.
  const lists = evidence.filter((e) => e.accountList || e.listed.some((id) => id !== "default"));
  const seen = evidence.flatMap((e) => [...e.listed, ...e.served]).filter(isExact);

  const rows = TASK_SIZES.map((size): SizeRowRecheck => {
    const selector = SIZE_TABLES[harness]![size].model ?? null;
    const checkedModel = check.models[size];
    const recheck: SizeRowRecheck["recheck"] = [];
    const unknown: RecheckUnknown[] = [];

    const latest = evidence.flatMap((e) => e.latest[size] ?? []);
    const served = latest.flatMap((run) => ("served" in run && isExact(run.served) ? [plainId(run.served)] : []));
    const changed = served.find((id) => id !== plainId(checkedModel));
    if (changed) recheck.push({ reason: "served-model-changed", model: changed });
    else if (!served.length) unknown.push("served-model");

    const newer = newerThan(checkedModel, seen);
    // One that already runs is said once, above.
    if (newer && newer !== changed) recheck.push({ reason: "newer-version-offered", model: newer });
    else if (!newer && !(lineOf(checkedModel) && evidence.some((e) => e.accountList))) unknown.push("newer-version");

    const refused = latest.some((run) => "refused" in run);
    // A row without a model runs on whatever the assistant starts with, so no list can miss it.
    const missing = selector !== null && lists.length > 0 && !lists.some((e) => e.listed.includes(selector));
    if (refused || missing) recheck.push({ reason: "model-gone" });
    else if (selector === null ? !served.length : !lists.length) unknown.push("still-offered");

    if (old) recheck.push({ reason: "check-too-old" });
    return { size, selector, checkedModel, recheck, unknown };
  });
  return { harness, checkedOn: check.on, rows };
}
