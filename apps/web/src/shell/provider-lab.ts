/**
 * Presentation helpers for the Agents > Provider Lab tab. They group what the Plane already
 * publishes (`GET /api/provider-lab/status`) by brand and list the other providers we tested
 * whose evidence has no read route. Nothing here reads or computes Lab state.
 */
import type { ProviderLabDecision } from "../api.js";

const BRANDS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^gemini-/i, "Gemini"],
  [/^claude-/i, "Claude"],
  [/^(gpt-|o\d)/i, "OpenAI"],
  [/(^|\/)ergo/i, "Ergo"],
  [/^qwen/i, "Qwen"],
];

/** The brand a model ID belongs to, for headings. The exact model ID stays secondary detail. */
export function providerBrand(model: string): string {
  return BRANDS.find(([pattern]) => pattern.test(model))?.[1] ?? "Other models";
}

/** Decisions grouped by brand, keeping the Plane's order within and across brands. */
export function decisionsByBrand(decisions: readonly ProviderLabDecision[]): Array<{ brand: string; decisions: ProviderLabDecision[] }> {
  const groups = new Map<string, ProviderLabDecision[]>();
  for (const decision of decisions) {
    const brand = providerBrand(decision.model);
    groups.set(brand, [...(groups.get(brand) ?? []), decision]);
  }
  return [...groups].map(([brand, items]) => ({ brand, decisions: items }));
}

const DOCS = "https://github.com/osovlanski/ai-control-plan/blob/main/docs";

/**
 * Providers we tested whose results this Plane does not serve. Static text: it says where the
 * evidence lives and makes no claim about the results themselves.
 */
export const UNREAD_LAB_PROVIDERS: ReadonlyArray<{ brand: string; tested: string; models: string; where: string; href: string }> = [
  {
    brand: "Gemini (manual runs)",
    tested: "Classification shadow v1 and v2, and a mixed-task smoke run, outside the schedule above.",
    models: "gemini-3.5-flash-lite, gemini-3.6-flash",
    where: "Reported aggregates in the evidence file",
    href: `${DOCS}/provider-lab/evidence.md`,
  },
  {
    brand: "Ergo (Amazon)",
    tested: "Coding comparison against Codex, through OpenRouter and Bedrock direct.",
    models: "amazon/ergo-1.0 (OpenRouter), global.amazon.ergo-1.0 (Bedrock)",
    where: "Reported aggregates and an offline replay",
    href: `${DOCS}/provider-lab/ergo-direct.md`,
  },
  {
    brand: "Ollama (local)",
    tested: "Task classification benchmark and Hebrew holdout on a personal Mac.",
    models: "qwen3:4b",
    where: "CLI runbook; reports stay on that machine",
    href: `${DOCS}/provider-lab.md#ollama-classification-benchmark-on-a-personal-mac`,
  },
  {
    brand: "Jev (TypeSafe)",
    tested: "Judges tool-call floor discovery through OpenRouter. It is a decision provider, not a Lab study.",
    models: "jev-1.16",
    where: "Floor discovery job output (CLI)",
    href: `${DOCS}/project-memory-log.md`,
  },
];
