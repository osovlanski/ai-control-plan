import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { exactBounds, TASK_KINDS, type TaskKind } from "@agent-plane/core";
import { LOCAL_MARGIN } from "../modules/local-task-shadow.js";
import { decide, predictions } from "./intake-abstention.js";
import { kindModel } from "./intake-linear.js";

export function frozenModel() {
  const bytes = readFileSync(new URL("./fixtures/intake-304.json.gz", import.meta.url));
  if (createHash("sha256").update(bytes).digest("hex") !== "3b741e586df2d6c6efe0aaa83bd84fd198d77cea407dee97735eaab122ad8221") throw new Error("Changed model");
  const entries = JSON.parse(gunzipSync(bytes).toString()) as [string, number[]][];
  return kindModel(new Map(entries.map(([g, w]) => [g, Float64Array.from(w)])));
}

export function parseCases(input: string) {
  const ids = new Set<string>();
  const cases = [];
  for (const [i, line] of input.split("\n").entries()) {
    if (!line.trim()) continue;
    try {
      const { id, goal, kind, approval, lang, cluster } = JSON.parse(line) as Record<string, unknown>;
      const expected = TASK_KINDS.find(k => k === kind);
      if (typeof id !== "string" || !id.trim() || ids.has(id) || typeof goal !== "string" || !goal.trim() ||
          !expected || typeof approval !== "boolean" || typeof lang !== "string" || !/^[a-zA-Z]{2,12}(-[a-zA-Z0-9]{1,8})*$/.test(lang) ||
          typeof cluster !== "string" || !cluster.trim()) throw new Error();
      ids.add(id);
      cases.push({ id, goal, expected, approval, lang, cluster });
    } catch {
      throw new Error(`Invalid case on line ${i + 1}`);
    }
  }
  if (!cases.length) throw new Error("Empty input");
  return cases;
}

interface ScoredRow {
  expected: TaskKind;
  rules: TaskKind;
  cluster: string;
}

interface Row extends ScoredRow {
  local: TaskKind;
  approval: boolean;
  lang: string;
}

export function rate<R extends { cluster: string }>(rows: R[], success: (row: R) => boolean) {
  const clusters = new Map<string, boolean>();
  let wins = 0;
  for (const row of rows) {
    const ok = success(row);
    if (ok) wins++;
    clusters.set(row.cluster, ok && clusters.get(row.cluster) !== false);
  }
  const passed = [...clusters.values()].filter(Boolean).length;
  return {
    wins, cases: rows.length, value: rows.length ? wins / rows.length : null,
    cluster95: { passed, total: clusters.size, ...exactBounds(passed, clusters.size) },
  };
}

/** A null prediction is a missing answer: wrong, and never a suggestion. */
export function arm<R extends ScoredRow>(rows: R[], predict: (row: R) => TaskKind | null) {
  const correct = (r: R) => predict(r) === r.expected;
  const suggests = (r: R) => predict(r) !== null && predict(r) !== r.rules;
  const confusion = TASK_KINDS.map(actual => {
    const counts = TASK_KINDS.map(k => rows.filter(r => r.expected === actual && predict(r) === k).length);
    const denominator = rows.filter(r => r.expected === actual).length + rows.filter(r => predict(r) === actual).length;
    const tp = counts[TASK_KINDS.indexOf(actual)]!;
    return { actual, predicted: Object.fromEntries(TASK_KINDS.map((k, i) => [k, counts[i]])), f1: denominator ? 2 * tp / denominator : 0 };
  });
  return {
    accuracy: rate(rows, correct), macroF1: confusion.reduce((sum, c) => sum + c.f1, 0) / confusion.length,
    confusion, suggestionPrecision: rate(rows.filter(suggests), correct), coverage: rate(rows, suggests),
  };
}

function summary(rows: Row[]) {
  return { approvalCount: rows.filter(r => r.approval).length, rules: arm(rows, r => r.rules), local: arm(rows, r => r.local) };
}

export function scoreExternal(input: string) {
  const cases = parseCases(input);
  const rows = predictions(cases, frozenModel()).map((r, i) => ({
    ...cases[i]!, rules: r.rules, local: decide(r, LOCAL_MARGIN),
  }));
  const languages = new Set(rows.map(r => r.lang));
  return {
    margin: LOCAL_MARGIN, overall: summary(rows),
    byLang: Object.fromEntries([...languages].map(lang => [lang, summary(rows.filter(r => r.lang === lang))])),
  };
}
