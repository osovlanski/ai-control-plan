import type { Comparison, Competitor, TaskDetail, TaskEvent } from "../api.js";
import { latestRunVerification, observedModel } from "../orbital.js";
import { agentName, chatTurn, runDuration } from "./chat-turn.js";
import { checksRow, modelLine, usedRow, type HowRow, type ModelLine } from "./how-facts.js";

/** Two or more results of one mission, side by side: the same lines for each, read from the plane's own records. */

export interface ComparedResult {
  runId: string;
  name: string;
  model: ModelLine | null;
  /** Said when the run did not finish its work, so its result is not told as a whole one. */
  unfinished: string | null;
  rows: HowRow[];
  reply: string | null;
  files: Array<{ path: string; /** No other result changed it. */ only: boolean }>;
  branch: string | null;
  outcome: "kept" | "not-kept" | null;
}

const DONE = new Set(["COMPLETED", "ENDED_OK"]);
const count = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`;

/** Only a mission that ran agents side by side has results to choose from. One agent taking over from another has not. */
export const isCompared = (c: Comparison | null): c is Comparison => !!c && (c.mode === "compare" || c.mode === "race") && c.competitors.length >= 2;

/** "Claude" and "Codex"; two of the same agent keep their own ids. */
function names(competitors: readonly Competitor[]): string[] {
  const plain = competitors.map(c => agentName(c.assistantId));
  const ids = competitors.map(c => c.assistantId);
  return plain.map((name, i) => plain.filter(p => p === name).length === 1 ? name
    : ids.filter(id => id === ids[i]).length === 1 ? ids[i]! : `${name} ${plain.slice(0, i + 1).filter(p => p === name).length}`);
}

function checked(c: Competitor, events: readonly TaskEvent[]): HowRow {
  const own = c.tests ? [c.tests.passed ? `${c.tests.passed} passed` : "", c.tests.failed ? `${c.tests.failed} failed` : ""].filter(Boolean).join(", ") : "";
  const ran = own ? `Its own tests: ${own}` : "";
  const row = checksRow(latestRunVerification(events, null, c.runId), { verification: null });
  if (row) return { ...row, sub: [row.sub, ran].filter(Boolean).join(". ") };
  return { id: "checks", name: "Checks", big: "Not checked", sub: ran || "Agentic OS ran no checks on it" };
}

function changed({ diff, branch }: Competitor): HowRow {
  const row = { id: "changes" as const, name: "Changes" };
  if (!diff) return { ...row, big: branch ? "Changes not known" : "No files changed", sub: branch ? "They could not be read" : "" };
  const n = diff.changedFiles.length;
  return { ...row, big: n ? `${count(n, "file")} changed` : "No files changed", sub: n ? `${count(diff.insertions, "line")} added, ${diff.deletions} removed` : "" };
}

export function comparedResults(comparison: Comparison, runs: TaskDetail["runs"], events: readonly TaskEvent[]): ComparedResult[] {
  const all = comparison.competitors;
  const called = names(all);
  return all.map((c, i) => {
    const own = events.filter(e => e.run_id === c.runId);
    const run = runs.find(r => r.id === c.runId);
    const time = c.durationMs === null ? "" : runDuration({ started_at: new Date(0).toISOString(), ended_at: new Date(c.durationMs).toISOString() });
    const files = c.diff?.changedFiles ?? [];
    return {
      runId: c.runId, name: called[i]!, branch: c.branch,
      model: run ? modelLine(run, observedModel(events, run.id)) : null,
      unfinished: DONE.has(c.state) ? null : c.state === "CANCELLED" ? "It was stopped before it finished." : "It did not finish its work.",
      rows: [
        { id: "time", name: "Time", big: time || "Time not known", sub: "" },
        checked(c, own),
        changed(c),
        usedRow([{ usage: c.usage }]) ?? { id: "used", name: "Used", big: "Tokens not reported", sub: "" },
      ],
      reply: chatTurn(own, true).reply?.text ?? null,
      files: files.map(path => ({ path, only: !all.some(o => o !== c && o.diff?.changedFiles.includes(path)) })),
      outcome: c.outcome === "winner" ? "kept" : comparison.decided ? "not-kept" : null,
    };
  });
}

const fileName = (path: string) => path.split("/").at(-1) || path;

/** What sets two results apart, in up to three short lines: the checks first, then the files, then the time. None for what is alike or not known. */
export function differences(comparison: Comparison, results: readonly ComparedResult[]): string[] {
  const [a, b] = results;
  const [ca, cb] = comparison.competitors;
  if (!a || !b || !ca || !cb || results.length !== 2) return [];
  const lines: string[] = [];
  const passed = (r: ComparedResult) => r.rows.find(row => row.id === "checks")?.tone === "good";
  if (passed(a) !== passed(b)) lines.push(`Only ${(passed(a) ? a : b).name} passed the checks.`);
  if (ca.diff && cb.diff) for (const [r, other] of [[a, b], [b, a]] as const) {
    const only = r.files.filter(f => f.only);
    if (!only.length) continue;
    lines.push(only.length === 1 ? `Only ${r.name} changed ${fileName(only[0]!.path)}.` : `${r.name} changed ${only.length} files that ${other.name} did not.`);
  }
  if (ca.durationMs !== null && cb.durationMs !== null) {
    const gap = Math.abs(ca.durationMs - cb.durationMs);
    // A gap this small says nothing about the work.
    if (gap >= 5000 && gap >= .2 * Math.max(ca.durationMs, cb.durationMs)) {
      const time = runDuration({ started_at: new Date(0).toISOString(), ended_at: new Date(gap).toISOString() });
      lines.push(`${(ca.durationMs < cb.durationMs ? a : b).name} was ${time} faster.`);
    }
  }
  return lines.slice(0, 3);
}

/** The line over the results: what there is to decide, or what was decided and where the kept work is. */
export function comparedHeadline(comparison: Comparison, results: readonly ComparedResult[]): { title: string; note: string } {
  const { decided } = comparison;
  const kept = results.find(r => r.outcome === "kept");
  if (!decided) return { title: `${results.length === 2 ? "Two" : results.length} results are ready. Which one do you keep?`,
    note: results.some(r => r.branch) ? "The one you keep is merged into this mission's branch. The other one stays on its own branch, so you can still look at it." : "The other one stays here, so you can still read it." };
  if (!kept) return { title: "This comparison is decided.", note: "" };
  return { title: decided.decidedBy === "race" ? `${kept.name} finished first, so its result was kept.` : `You kept ${kept.name}'s result.`,
    note: decided.mergedRef ? "It is merged into this mission's branch. The other one is still on its own branch."
      : kept.branch ? "It was not merged, so it is still on its own branch." : "" };
}
