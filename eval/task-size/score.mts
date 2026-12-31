/** Offline: the word rule and Jev's answers against the labels in cases.jsonl. `tsx score.mts [answers.jsonl]` */
import { readFileSync } from "node:fs";
import { sizeOf } from "../../packages/core/src/task-size.ts";
import { TASK_CLASSIFIER_BATTERY } from "../../packages/core/src/task-classifier.ts";
import { QUESTION } from "./ask-jev.mjs";

const SIZES = ["trivial", "small", "normal", "hard"];
const q = TASK_CLASSIFIER_BATTERY.complexity as { instructions: string; criteria: string[] };
if (!QUESTION.instructions.startsWith(q.instructions) || String(q.criteria) !== String(QUESTION.criteria)) throw new Error("the plane's question changed");
const read = (p: string | URL) => readFileSync(p, "utf8").trim().split("\n").map((l) => JSON.parse(l));
const cases = read(new URL("cases.jsonl", import.meta.url)) as Array<{ id: string; size: string; goal: string }>;

function report(name: string, answer: (c: (typeof cases)[number]) => string | undefined, sizes = SIZES) {
  const rank = (s: string) => Math.max(0, sizes.indexOf(s)); // without a trivial size, trivial counts as the lowest one
  const table: Record<string, Record<string, number>> = {}; const misses: string[] = []; let right = 0, low = 0, high = 0, none = 0;
  for (const c of cases) {
    const got = answer(c); (table[c.size] ??= {})[got ?? "none"] = (table[c.size]![got ?? "none"] ?? 0) + 1;
    if (!got) { none++; continue; }
    const d = rank(got) - rank(c.size); if (d === 0) right++; else { d < 0 ? low++ : high++; misses.push(`${c.id} ${c.size} -> ${got}: ${c.goal.slice(0, 90)}`); }
  }
  console.log(`\n${name}: right ${right}/${cases.length}, too low ${low}, too high ${high}, no answer ${none}`); console.table(table); console.log(misses.join("\n"));
}
report("words", (c) => sizeOf({ goal: c.goal, constraints: [], profile: "auto" }).size, ["small", "normal", "hard"]);
if (process.argv[2]) {
  const rows = new Map(read(process.argv[2]).map((r) => [r.id, r]));
  // The plane's own reading: the likeliest level, a tie going to the larger one.
  const level = (c: { id: string }) => { const p = rows.get(c.id)?.probabilities as number[] | undefined; return p && QUESTION.criteria[p.lastIndexOf(Math.max(...p))]; };
  const map: Record<string, string> = { trivial: "trivial", small: "small", moderate: "normal", large: "hard", architectural: "hard" };
  report("Jev, four sizes", (c) => { const l = level(c); return l && map[l]; });
  report("Jev, on the words' three sizes", (c) => { const l = level(c); return l && (l === "trivial" ? "small" : map[l]); }, ["small", "normal", "hard"]);
  const ms = [...rows.values()].map((r) => r.ms).sort((a, b) => a - b); console.log("ms median, p95, max:", ms[ms.length >> 1], ms[Math.ceil(ms.length * 0.95) - 1], ms.at(-1), "tokens:", [...rows.values()].reduce((n, r) => n + (r.inputTokens ?? 0), 0));
}
