/**
 * Scores one replay's `--rows` file against a labelled case file (the #584
 * format, plus optional boolean `needs_repo` and `high_stakes`). Offline:
 * no model, key or network. Output holds aggregates only, never goal text.
 */
import { classifyTaskV1, TASK_KINDS, type TaskKind } from "@agent-plane/core";
import { goalHash, type Outcome } from "../modules/k20-judge-replay.js";
import { arm, parseCases, rate } from "./intake-external.js";

/** The replay report's reading convention for a yes/no probability. Not a tuned threshold. */
const YES = 0.5;
const OUTCOMES: Outcome[] = ["answered", "timeout", "invalid", "error", "not-run"];

interface AnswerRow {
  id: string;
  goalSha256: string;
  judge: string;
  model: string;
  synthetic: boolean;
  outcome: Outcome;
  modelReported?: string;
  kind?: TaskKind;
  needsRepo?: number;
  highStakes?: number;
  latencyMs?: number;
  usage?: Record<string, number>;
}

const isProbability = (v: unknown) => typeof v === "number" && v >= 0 && v <= 1;

function parseRows(input: string): Map<string, AnswerRow> {
  const rows = new Map<string, AnswerRow>();
  let run: string | undefined;
  for (const [i, line] of input.split("\n").entries()) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line) as AnswerRow;
      if (typeof r.id !== "string" || rows.has(r.id) || typeof r.goalSha256 !== "string" || typeof r.judge !== "string" ||
          typeof r.model !== "string" || typeof r.synthetic !== "boolean" || !OUTCOMES.includes(r.outcome) ||
          (r.outcome === "answered" && !(TASK_KINDS.includes(r.kind!) && isProbability(r.needsRepo) && isProbability(r.highStakes)))) throw new Error();
      const key = JSON.stringify([r.judge, r.model, r.synthetic]);
      if (run !== undefined && key !== run) throw new Error();
      run = key;
      rows.set(r.id, r);
    } catch {
      throw new Error(`Invalid row on line ${i + 1}`);
    }
  }
  if (!rows.size) throw new Error("Empty rows");
  return rows;
}

/** The labels #584 does not read. Absent or null means unlabelled. */
function yesNoLabels(input: string) {
  const labels = new Map<string, { needsRepo: boolean | null; highStakes: boolean | null }>();
  for (const [i, line] of input.split("\n").entries()) {
    if (!line.trim()) continue;
    const c = JSON.parse(line) as { id: string; needs_repo?: unknown; high_stakes?: unknown };
    const label = (v: unknown) => {
      if (v === undefined || v === null) return null;
      if (typeof v !== "boolean") throw new Error(`Invalid case on line ${i + 1}`);
      return v;
    };
    labels.set(c.id, { needsRepo: label(c.needs_repo), highStakes: label(c.high_stakes) });
  }
  return labels;
}

interface Scored {
  expected: TaskKind;
  rules: TaskKind;
  cluster: string;
  lang: string;
  needsRepo: boolean | null;
  highStakes: boolean | null;
  answer: AnswerRow;
}

/** A missing answer is wrong, and a missed positive when the label is yes. */
function yesNo(rows: Scored[], key: "needsRepo" | "highStakes") {
  const labelled = rows.filter((r) => r[key] !== null);
  const said = (r: Scored) => (r.answer.outcome === "answered" ? r.answer[key]! >= YES : null);
  return {
    accuracy: rate(labelled, (r) => said(r) === r[key]),
    positives: labelled.filter((r) => r[key]).length,
    missedPositives: labelled.filter((r) => r[key] && said(r) !== true).length,
    falsePositives: labelled.filter((r) => !r[key] && said(r) === true).length,
  };
}

function summary(rows: Scored[]) {
  const answered = rows.filter((r) => r.answer.outcome === "answered");
  const judged = (r: Scored) => (r.answer.outcome === "answered" ? r.answer.kind! : null);
  return {
    cases: rows.length,
    outcomes: Object.fromEntries(OUTCOMES.map((o) => [o, rows.filter((r) => r.answer.outcome === o).length])),
    rules: arm(rows, (r) => r.rules),
    judge: arm(rows, judged),
    answeredAccuracy: rate(answered, (r) => judged(r) === r.expected),
    needsRepo: yesNo(rows, "needsRepo"),
    highStakes: yesNo(rows, "highStakes"),
  };
}

export function scoreJudge(casesInput: string, rowsInput: string) {
  const cases = parseCases(casesInput);
  const labels = yesNoLabels(casesInput);
  const answers = parseRows(rowsInput);
  const rows: Scored[] = cases.map((c) => {
    const answer = answers.get(c.id);
    if (!answer) throw new Error("A case has no row: score the case file that was run, or a subset of it");
    if (answer.goalSha256 !== goalHash(c.goal)) throw new Error("A goal changed since the run");
    return { expected: c.expected, rules: classifyTaskV1(c.goal), cluster: c.cluster, lang: c.lang, ...labels.get(c.id)!, answer };
  });
  const first = rows[0]!.answer;
  const sum = (values: Record<string, number>[]) => {
    const total: Record<string, number> = {};
    for (const v of values) for (const [k, n] of Object.entries(v)) total[k] = (total[k] ?? 0) + n;
    return total;
  };
  const latency = rows.filter((r) => r.answer.outcome === "answered" && r.answer.latencyMs !== undefined)
    .map((r) => r.answer.latencyMs!).sort((a, b) => a - b);
  const at = (q: number) => latency[Math.ceil(q * latency.length) - 1] ?? null;
  return {
    judge: first.judge,
    model: first.model,
    synthetic: first.synthetic,
    modelsReported: [...new Set(rows.flatMap((r) => r.answer.modelReported ?? []))].sort(),
    complete: rows.every((r) => r.answer.outcome !== "not-run"),
    rowsNotScored: answers.size - rows.length,
    // Fake timings and tokens are not evidence about anything.
    latencyMs: first.synthetic ? null : { answered: latency.length, p50: at(0.5), p95: at(0.95) },
    usage: first.synthetic ? null : sum(rows.flatMap((r) => (r.answer.usage ? [r.answer.usage] : []))),
    overall: summary(rows),
    byLang: Object.fromEntries([...new Set(rows.map((r) => r.lang))].map((l) => [l, summary(rows.filter((r) => r.lang === l))])),
  };
}
