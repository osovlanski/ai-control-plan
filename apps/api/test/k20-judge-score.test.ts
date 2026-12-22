import { expect, it, vi } from "vitest";
import { runCli, type Deps } from "../src/modules/k20-judge-replay.js";
import { scoreJudge } from "../src/provider-lab/judge-score.js";

const cases = [
  { id: "a", goal: "Review this synthetic diff", kind: "review", approval: false, lang: "en", cluster: "one", high_stakes: true },
  { id: "b", goal: "Implement the synthetic parser", kind: "coding", approval: false, lang: "en", cluster: "one", needs_repo: true },
  { id: "c", goal: "Research synthetic options", kind: "research", approval: false, lang: "en", cluster: "two", high_stakes: false },
];
const jsonl = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join("\n");
const input = jsonl(cases);

/** The real replay with its fake judge, so the two tools cannot drift apart. */
async function replay(...flags: string[]) {
  const files = new Map<string, string>();
  const deps: Deps = {
    env: {}, now: () => 0, fetch: vi.fn(), workspace: vi.fn(() => { throw new Error("not read"); }),
    readFile: () => input, writeFile: (path, text) => void files.set(path, text),
  };
  const result = await runCli(["--out", "/r/report.md", "--rows", "/r/rows.jsonl", "--corpus", "/r/cases.jsonl", ...flags], deps, "unused");
  return { result, rows: files.get("/r/rows.jsonl")! };
}

const answered = (rows: string) => rows.trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);

it("writes rows without goal text and scores them against the labels", async () => {
  const { rows } = await replay("--max-requests", "3");
  for (const c of cases) expect(rows).not.toContain(c.goal);
  const set = (r: Record<string, unknown>, kind: string, highStakes: number) =>
    ({ ...r, outcome: "answered", kind, needsRepo: 0.5, highStakes });
  const [a, b, c] = answered(rows);
  const scored = scoreJudge(input, jsonl([set(a!, "review", 0.9), set(b!, "review", 0.1), { ...c, outcome: "timeout" }]));
  expect(scored).toMatchObject({ judge: "fake", synthetic: true, complete: true, latencyMs: null, rowsNotScored: 0 });
  expect(scored.overall.judge.accuracy).toMatchObject({ value: 1 / 3, cluster95: { total: 2, passed: 0 } });
  expect(scored.overall.answeredAccuracy.value).toBe(0.5);
  expect(scored.overall.highStakes).toMatchObject({ accuracy: { wins: 1, cases: 2 }, positives: 1, missedPositives: 0, falsePositives: 0 });
  expect(scored.overall.needsRepo.accuracy).toMatchObject({ wins: 1, cases: 1 });
  expect(JSON.stringify(scored)).not.toContain(cases[0]!.goal);
});

it("scores a subset, marks a capped run incomplete and refuses mismatched files", async () => {
  const { rows } = await replay("--max-requests", "1", "--allow-partial");
  expect(scoreJudge(input, rows).complete).toBe(false);
  expect(scoreJudge(jsonl([cases[0]]), rows).rowsNotScored).toBe(2);
  expect(() => scoreJudge(jsonl([{ ...cases[0], goal: "edited" }]), rows)).toThrow("A goal changed");
  expect(() => scoreJudge(jsonl([{ ...cases[0], id: "z" }]), rows)).toThrow("A case has no row");
  expect(() => scoreJudge(jsonl([{ ...cases[0], high_stakes: "yes" }]), rows)).toThrow("Invalid case on line 1");
  const [a, b] = answered(rows);
  expect(() => scoreJudge(input, jsonl([a, { ...b, model: "other" }]))).toThrow("Invalid row on line 2");
});

it("keeps the report path and the corpus safe from --rows", async () => {
  for (const clash of ["/r/report.md", "/r/cases.jsonl"]) {
    const { result } = await replay("--max-requests", "3", "--rows", clash);
    expect(result.code).toBe(2);
  }
});
