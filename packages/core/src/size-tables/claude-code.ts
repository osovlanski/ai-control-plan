import type { HarnessSizes, SizeRow, SizeTable } from "./types.js";

/**
 * Anthropic: start Opus and Sonnet at medium, and raise it where checking the work matters. Nothing here goes
 * above high: the levels over it are for a person's own choice. `sonnet` and the default are names that move
 * by themselves to a newer version.
 */
export const CLAUDE_CODE_SIZES: HarnessSizes = Object.freeze({
  rows: Object.freeze<SizeTable>({ small: { model: "sonnet", effort: "medium" }, normal: { effort: "medium" }, hard: { effort: "high" } }),
  checked: Object.freeze({
    on: "2026-12-29",
    models: Object.freeze({ small: "claude-sonnet-5-6", normal: "claude-opus-5-6", hard: "claude-opus-5-6" }),
    source: "https://platform.claude.com/docs/en/about-claude/models/overview",
  }),
});

/**
 * What a clear task (`task-clear.ts`) would run on first. Only recorded today, never used to choose. Anthropic
 * recommends Sonnet for bug fixes and targeted changes, with medium as the start.
 */
export const CLAUDE_CODE_CLEAR: Readonly<SizeRow> = Object.freeze<SizeRow>({ model: "sonnet", effort: "medium" });
