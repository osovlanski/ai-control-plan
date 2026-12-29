import type { HarnessSizes, SizeTable } from "./types.js";

/**
 * A level here belongs to its own model (OpenAI: a small model at a high effort, a large one at a low effort),
 * and `decideTaskSize` hands both or neither. Hard work stays on Sol and raises its level: at high it scores
 * above Astra 6.3 at low on every measure read. Those measure writing, not reviewing. Nothing goes above high: the levels over it are for a
 * person's own choice. These are fixed ids, which stay behind when a newer version comes.
 */
export const CODEX_SIZES: HarnessSizes = Object.freeze({
  rows: Object.freeze<SizeTable>({
    small: { model: "gpt-6-luna", effort: "high" }, normal: { model: "gpt-6.2-sol", effort: "medium" }, hard: { model: "gpt-6.2-sol", effort: "high" },
  }),
  checked: Object.freeze({
    on: "2026-12-28",
    models: Object.freeze({ small: "gpt-6-luna", normal: "gpt-6.2-sol", hard: "gpt-6.2-sol" }),
    source: "https://artificialanalysis.ai for the hard row; the account's own model list and one short run of each model on 2026-12-26",
  }),
});
