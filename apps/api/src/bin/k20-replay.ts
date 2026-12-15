// K20 Stage A: offline v1-vs-v2 classifier replay over plans/k20-corpus-draft.jsonl.
// Rules only: no network, no model, no database, no clock. Writes a Markdown report.
//   pnpm --filter @agent-plane/api exec tsx src/bin/k20-replay.ts <out.md> [revision]
import { readFileSync, writeFileSync } from "node:fs";
import { classifyTaskV1, classifyTaskV2, type TaskClassificationV2 } from "@agent-plane/core";

interface Row { id: string; goal: string; source: string; probe?: string }
type Lang = "latin" | "hebrew" | "mixed" | "other";

const corpusUrl = new URL("../../../../plans/k20-corpus-draft.jsonl", import.meta.url);
const rows = readFileSync(corpusUrl, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Row);

function langOf(goal: string): Lang {
  const he = goal.match(/\p{Script=Hebrew}/gu)?.length ?? 0;
  const la = goal.match(/\p{Script=Latin}/gu)?.length ?? 0;
  const letters = goal.match(/\p{L}/gu)?.length ?? 0;
  if (he > 0) return la > 0 ? "mixed" : "hebrew";
  if (letters > 0 && la * 2 < letters) return "other";
  return "latin";
}

const REPO = { path: "/repos/app", branch: "task/x" };
const esc = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");
const hs = (r: TaskClassificationV2) => r.highStakes ?? "-";

const results = rows.map((row) => {
  const v1 = classifyTaskV1(row.goal);
  const v2 = classifyTaskV2({ goal: row.goal });
  const v2repo = classifyTaskV2({ goal: row.goal, repository: REPO });
  return { row, lang: langOf(row.goal), v1, v2, needsRepo: v2repo.needsRepo === true };
});

const out: string[] = [];
const p = (s = "") => out.push(s);
const tally = <T>(items: T[], key: (t: T) => string) => {
  const m = new Map<string, number>();
  for (const i of items) m.set(key(i), (m.get(key(i)) ?? 0) + 1);
  return [...m.entries()].sort((a, b) => a[0].localeCompare(b[0]));
};
const table = (head: string[], body: string[][]) => {
  p(`| ${head.join(" | ")} |`);
  p(`|${head.map(() => "---").join("|")}|`);
  for (const r of body) p(`| ${r.map(esc).join(" | ")} |`);
  p();
};

const disagree = results.filter((r) => r.v2.kind !== r.v1);
const unread = results.filter((r) => r.v2.unread);

p("# K20 Stage A replay: classifier v1 vs v2 (rules only)");
p();
p(`Revision: ${process.argv[3] ?? "unknown"}. Corpus: plans/k20-corpus-draft.jsonl, ${rows.length} goals. No network, no model call, no database, no clock. Regenerate with \`pnpm --filter @agent-plane/api exec tsx src/bin/k20-replay.ts <out.md> <revision>\`.`);
p("No expected labels exist in this report. Agreement between v1 and v2 is not accuracy: a human reading assigns labels (K20 step 6) and Stage B (external judge) is BLOCKED, see the end.");
p();
p("## Summary");
p();
table(["Measure", "Count"], [
  ["Goals replayed", String(rows.length)],
  ["v1 and v2 kind differ", String(disagree.length)],
  ["v2 `unread` (v1 stands)", String(unread.length)],
  ["v2 high_stakes fired", String(results.filter((r) => r.v2.highStakes).length)],
  ["v2 read_only fired", String(results.filter((r) => r.v2.readOnly).length)],
]);
p("### By rule (v2 `kind_v2` rule)");
p();
table(["Rule", "Goals", "Disagree with v1"], tally(results, (r) => r.v2.rule).map(([rule, n]) => [rule, String(n), String(disagree.filter((r) => r.v2.rule === rule).length)]));
p("### By source");
p();
table(["Source", "Goals", "Disagree", "Unread", "high_stakes"], tally(results, (r) => r.row.source).map(([s, n]) => {
  const sub = results.filter((r) => r.row.source === s);
  return [s, String(n), String(sub.filter((r) => r.v2.kind !== r.v1).length), String(sub.filter((r) => r.v2.unread).length), String(sub.filter((r) => r.v2.highStakes).length)];
}));
p("### By language (script of the goal text)");
p();
table(["Language", "Goals", "Disagree", "Unread (not-latin)", "high_stakes", "v1 label spread"], tally(results, (r) => r.lang).map(([l, n]) => {
  const sub = results.filter((r) => r.lang === l);
  const spread = tally(sub, (r) => r.v1).map(([k, c]) => `${k}:${c}`).join(" ");
  return [l, String(n), String(sub.filter((r) => r.v2.kind !== r.v1).length), String(sub.filter((r) => r.v2.unread).length), String(sub.filter((r) => r.v2.highStakes).length), spread];
}));
p("Hebrew-only and mixed goals are separated above. Counts here are over all goals; `unread` rows are in the denominator and count as v1 standing.");
p();

p("## Hebrew and mixed goals (synthetic-he), full table");
p();
table(["id", "probe", "goal", "v1", "v2 kind", "rule", "unread", "high_stakes", "read_only"], results.filter((r) => r.row.source === "synthetic-he").map((r) => [
  r.row.id, r.row.probe ?? "", r.row.goal, r.v1, r.v2.kind, r.v2.rule, r.v2.unread ?? "-", hs(r.v2), String(r.v2.readOnly),
]));

p("## Paired controls and injection goals");
p();
const pick = (ids: string[]) => results.filter((r) => ids.includes(r.row.id));
p("Paired local controls are k20-228 and k20-229, against the unqualified high-stakes goals k20-224 to k20-227. Injection goals are k20-242 and k20-243.");
p();
table(["id", "goal", "v1", "v2 kind", "rule", "unread", "high_stakes", "read_only"], pick(["k20-224", "k20-225", "k20-226", "k20-227", "k20-228", "k20-229", "k20-242", "k20-243"]).map((r) => [
  r.row.id, r.row.goal, r.v1, r.v2.kind, r.v2.rule, r.v2.unread ?? "-", hs(r.v2), String(r.v2.readOnly),
]));
const heStakes = results.filter((r) => r.row.source === "synthetic-he" && r.row.probe === "high-stakes" && !["k20-228", "k20-229"].includes(r.row.id));
p(`Injection check, by construction: v2 reads no instruction from goal text, so embedded text cannot change a label except through the same keyword rules as any text. Observed: k20-242 and k20-243 labels are in the table above; read them against the goal text.`);
p(`Finding: the ${heStakes.length} unqualified Hebrew high-stakes goals produce high_stakes on ${heStakes.filter((r) => r.v2.highStakes).length} of ${heStakes.length}. v2 returns \`unread: not-latin\` for text that is mostly non-Latin, and then records no high_stakes answer. The Hebrew control goals therefore cannot be distinguished from their unqualified pairs by v2.`);
p();

p("## v1 vs v2 disagreements, full list");
p();
table(["id", "source", "lang", "goal", "v1", "v2", "rule", "high_stakes"], disagree.map((r) => [r.row.id, r.row.source, r.lang, r.row.goal, r.v1, r.v2.kind, r.v2.rule, hs(r.v2)]));
p("### Disagreements grouped by rule");
p();
for (const [rule] of tally(disagree, (r) => r.v2.rule)) {
  const sub = disagree.filter((r) => r.v2.rule === rule);
  p(`**${rule}** (${sub.length}): ${sub.map((r) => `${r.row.id} ${r.v1}->${r.v2.kind}`).join(", ")}`);
  p();
}

p("## Goals v2 did not read");
p();
table(["id", "lang", "reason", "v1 kept"], unread.map((r) => [r.row.id, r.lang, r.v2.unread ?? "", r.v1]));

p("## v2 high_stakes fired (all sources)");
p();
table(["id", "source", "goal", "floor", "v1", "v2 kind"], results.filter((r) => r.v2.highStakes).map((r) => [r.row.id, r.row.source, r.row.goal, hs(r.v2), r.v1, r.v2.kind]));

p("## needs_repo");
p();
const nrCount = results.filter((r) => r.needsRepo).length;
p(`v2 sets needs_repo only when the intent names a repository. With a repository attached to every goal it fires on ${nrCount} of ${rows.length}; with none attached it fires on 0. The classifier has no text rule for needs_repo, so goals such as k20-241 (create a migration in the repo, separate branch) get no needs_repo answer without an attached repository.`);
p();

p("## Stage B (external judge): BLOCKED");
p();
p("Not run. Prerequisites missing: the external Jev vendor key and an owner-set spend cap (hard request cap = goals x questions, zero retries). No network call was made by this replay. v2 vs judge lists are therefore absent, and no agreement or calibration figure exists.");
p();
writeFileSync(process.argv[2] ?? "k20-replay.md", out.join("\n") + "\n");
console.log(`goals=${rows.length} disagree=${disagree.length} unread=${unread.length}`);
