import type { HarnessSizes, SizeTable } from "./types.js";

/**
 * OpenAI: a small model at a high effort, a large one at a low effort. So a level here belongs to its own
 * model, and `decideTaskSize` hands both or neither. Nothing goes above high: the levels over it are for a
 * person's own choice. These are fixed ids, which stay behind when a newer version comes.
 */
export const CODEX_SIZES: HarnessSizes = Object.freeze({
  rows: Object.freeze<SizeTable>({
    small: { model: "gpt-6-luna", effort: "high" }, normal: { model: "gpt-6.2-sol", effort: "medium" }, hard: { model: "gpt-6.3-astra", effort: "low" },
  }),
  checked: Object.freeze({
    on: "2026-12-26",
    models: Object.freeze({ small: "gpt-6-luna", normal: "gpt-6.2-sol", hard: "gpt-6.3-astra" }),
    source: "the account's own model list, and one short run of each row on Codex CLI 0.179.0",
  }),
});
