/**
 * What each task size runs on: one file per harness, because each table changes for its own reason (a new
 * model, a new effort scale). `task-size.ts` decides the size and knows no vendor.
 *
 * The key is the harness, not the vendor, because an effort level belongs to a harness. Two limits:
 * - `openrouter` also runs on the `codex` harness (`runtime-kinds.ts`), so a DeepSeek or Gemini model through
 *   OpenRouter would share Codex's table. That case needs a key by provider first.
 * - A new assistant needs more than a file here: a runtime row (`runtime-kinds.ts`), an adapter, an effort
 *   ladder (`effort.ts`) and the check in `resolveTaskSizes` (`apps/api/src/config.ts`).
 */
import { CLAUDE_CODE_CLEAR, CLAUDE_CODE_SIZES } from "./claude-code.js";
import { CODEX_SIZES } from "./codex.js";
import type { ClearRow, SizeRow, SizeTable, SizeTableCheck, SizeTableOverrides, TaskSizeName } from "./types.js";

export * from "./types.js";

export const SIZE_TABLES: Readonly<Record<string, SizeTable>> = Object.freeze({ "claude-code": CLAUDE_CODE_SIZES.rows, codex: CODEX_SIZES.rows });
/** When each of those tables was checked, by the same key. */
export const SIZE_TABLE_CHECKS: Readonly<Record<string, Readonly<SizeTableCheck>>> = Object.freeze({ "claude-code": CLAUDE_CODE_SIZES.checked, codex: CODEX_SIZES.checked });
/** The rows for a clear task, by the same key. Read by `task-clear.ts`, apart from the sizes. */
export const CLEAR_TASK_ROWS: Readonly<Record<string, Readonly<ClearRow>>> = Object.freeze({ "claude-code": CLAUDE_CODE_CLEAR });
/** A harness without a table of its own: an effort, and no model. */
export const PLAIN_TABLE: SizeTable = Object.freeze({ small: { effort: "medium" }, normal: { effort: "medium" }, hard: { effort: "high" } });

/** The row one assistant uses for a size: its harness's table, with the operator's own changes over it. */
export function sizeRow(harness: string | undefined, size: TaskSizeName, own?: SizeTableOverrides): SizeRow {
  const table = harness !== undefined && Object.hasOwn(SIZE_TABLES, harness) ? SIZE_TABLES[harness]! : undefined;
  return table ? { ...table[size], ...own?.[size] } : PLAIN_TABLE[size];
}
