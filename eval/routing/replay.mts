/** Run from eval with node --import tsx routing/replay.mts [recorded-judgments.jsonl]. No network or adapter. */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { classifyTaskV1 } from "../../packages/core/src/task-classifier.ts";
import { sizeOf, SIZE_TABLES, type JudgedSize } from "../../packages/core/src/task-size.ts";
import { codexCallableTools, reviewedAgentForAsset } from "../../packages/core/src/installed-agents.ts";

const read = (url: URL | string) => readFileSync(url, "utf8").trim().split("\n").map(row => JSON.parse(row));
const prior = new Set(read(new URL("../task-size/cases.jsonl", import.meta.url)).map(row => row.goal));
type Family = { id: string; band: "ordinary" | "hard" | "capability"; coding: boolean; app?: string; tool?: string } &
  Partial<Record<"he" | "en" | "mixed", string>>;
const families: Family[] = read(new URL("families.jsonl", import.meta.url));
const seen = new Set<string>();
const cases = families.flatMap(f => (["he", "en", "mixed"] as const).flatMap(lang => {
  const goal = f[lang];
  if (!goal) return [];
  if (prior.has(goal) || seen.has(goal)) throw Error("duplicate or calibration goal");
  seen.add(goal);
  return [{ ...f, lang, goal, key: f.id + "-" + lang }];
}));
if (families.length !== 12 || families.some(f => cases.filter(c => c.id === f.id).length !== 2) ||
    ["en","he","mixed"].some(l => cases.filter(c => c.lang === l).length !== 8)) throw Error("unbalanced cohort");

// Lab-only optional coding tag. Never alter stored kind or authorize a tool from it.
const codingTagV1 = (goal: string) => classifyTaskV1(goal) === "coding" ||
  /(?:^|\s)(?:תקן|תקני|לתקן)\s+(?:את\s+)?(?:ה?באג|שגיאת הכתיב)(?:\s|$)/u.test(goal);
const answers = new Map<string, JudgedSize>();
if (process.argv[2]) {
  for (const row of read(resolve(process.argv[2]))) {
    if (!cases.some(c => c.key === row.key && c.goal === row.goal) || answers.has(row.key) ||
        !["trivial", "small", "moderate", "large", "architectural"].includes(row.level) ||
        typeof row.highStakes !== "boolean") throw Error("invalid or duplicate recorded answer");
    answers.set(row.key, { level: row.level, highStakes: row.highStakes });
  }
}
const decisions = cases.map(c => {
  const intent = { goal: c.goal, constraints: [], profile: "auto" as const };
  const judged = answers.get(c.key);
  const size = sizeOf({ ...intent, judged });
  const release = c.app ? reviewedAgentForAsset("installed.skill:" + c.app) : undefined;
  if (c.tool && !release?.tools.includes(c.tool)) throw Error("unknown tool");
  const callable = !c.tool || codexCallableTools(release, false).includes(c.tool);
  // Same offered selectors, no pins or overrides. D has no historical observations, so retains C's size.
  const primary = SIZE_TABLES["claude-code"]![size.size];
  const fallback = SIZE_TABLES.codex![size.size];
  const A = "opus", B = "sonnet", C = primary.model ?? A;
  return { key: c.key, family: c.id, lang: c.lang, band: c.band, coding: c.coding,
    v1: classifyTaskV1(c.goal) === "coding", tagV1: codingTagV1(c.goal),
    basis: judged ? "recorded" : "words", size, A, B, C,
    D: { claude: { model: C, effort: primary.effort }, codexOnly: callable ? fallback : "hold" } };
});
const misses = (field: "v1" | "tagV1") => decisions.filter(c => c[field] !== c.coding).map(c => c.key);
const hardUnder = (field: "A" | "B" | "C") => [...new Set(decisions.filter(c => c.band === "hard" && c[field] === "sonnet").map(c => c.family))];
console.log(JSON.stringify({ roots: cases.length, families: families.length, recordedJudgeAnswers: answers.size,
  optionalCodingTagMismatches: { v1: misses("v1"), tagV1: misses("tagV1") },
  hardFamiliesStartingOnMiddle: { A: hardUnder("A"), B: hardUnder("B"), C: hardUnder("C") },
  outcomes: null, decisions }, null, 2));
