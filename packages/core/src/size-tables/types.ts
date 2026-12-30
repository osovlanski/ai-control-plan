import type { TaskEffortLevel } from "../effort.js";

export const TASK_SIZES = ["small", "normal", "hard"] as const;
export type TaskSizeName = (typeof TASK_SIZES)[number];

/** What one size runs on. A row without a model keeps the assistant's default one. */
export interface SizeRow { model?: string; effort: TaskEffortLevel }
/** A clear task's two steps. Both name a model: the rule stays out where the assistant does not offer both. */
export interface ClearRow { first: Readonly<Required<SizeRow>>; next: Readonly<Required<SizeRow>> }
export type SizeTable = Readonly<Record<TaskSizeName, Readonly<SizeRow>>>;
/** The rows an operator changed for one assistant (`models.taskSizes`). */
export type SizeTableOverrides = Partial<Record<TaskSizeName, Partial<SizeRow>>>;

/** When a table was last checked, and the exact model each of its rows ran on then. A record only: it decides nothing (`recheck.ts` compares it with what runs). */
export interface SizeTableCheck {
  /** `YYYY-MM-DD`. */
  on: string;
  /** Exact ids, also where a row says an alias or nothing. */
  models: Readonly<Record<TaskSizeName, string>>;
  source: string;
}
/** One harness's file: its rows, and beside them, not in them, their check. */
export interface HarnessSizes { rows: SizeTable; checked: Readonly<SizeTableCheck> }
