import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Comparison, TaskDetail, TaskEvent } from "../api.js";
import { ComparedResults } from "./ComparedResults.js";
import { comparedHeadline, comparedResults, differences, isCompared } from "./compared.js";

const event = (run_id: string, seq: number, type: string, payload: unknown) => ({ run_id, seq, ts: new Date(seq * 1000).toISOString(), type, summary: "", payload }) as unknown as TaskEvent;
const verdict = (run: string, seq: number, status: string) => event(run, seq, "verification.result", { passed: status === "passed",
  checks: [{ checkId: "t", name: "tests", required: true, passed: status === "passed", status, summary: `tests ${status}` }] });
const side = (runId: string, assistantId: string, more: object = {}) => ({ runId, assistantId, state: "COMPLETED", outcome: null, branch: `aos/${runId}`, durationMs: 60_000,
  usage: { inputTokens: 1000, outputTokens: 200 }, tests: null, diff: { diffStat: "", changedFiles: ["src/a.ts"], insertions: 3, deletions: 1 }, ...more });
const compared = (more: object = {}, a: object = {}, b: object = {}) => ({ mode: "compare", decided: null,
  competitors: [side("r1", "personal-codex", a), side("r2", "personal-claude", b)], ...more }) as Comparison;
const runs = [{ id: "r1", assistant_id: "personal-codex", started_at: "", ended_at: "x", state: "COMPLETED" }, { id: "r2", assistant_id: "personal-claude", started_at: "", ended_at: "x", state: "COMPLETED" }] as unknown as TaskDetail["runs"];
const events = [event("r1", 1, "message", { text: "Codex did it." }), verdict("r1", 2, "passed"), event("r2", 3, "message", { text: "Claude did it." }), verdict("r2", 4, "failed")];
const html = (c: Comparison, waiting: boolean) => renderToStaticMarkup(<ComparedResults taskId="t" comparison={c} runs={runs} events={events} waiting={waiting} onKept={() => {}} />);

describe("which missions have results to choose from", () => {
  it("is only one that ran agents side by side, never one agent taking over from another", () => {
    expect(isCompared(compared())).toBe(true);
    expect(isCompared(compared({ mode: "race" }))).toBe(true);
    expect(isCompared(compared({ mode: "single" }))).toBe(false);
    expect(isCompared(null)).toBe(false);
  });
});

describe("the results", () => {
  it("gives each its own answer and checks, and the same lines in the same order", () => {
    const [a, b] = comparedResults(compared(), runs, events);
    expect([a!.reply, b!.reply]).toEqual(["Codex did it.", "Claude did it."]);
    expect(a!.rows.map(r => r.id)).toEqual(["time", "checks", "changes", "used"]);
    expect(b!.rows.map(r => r.id)).toEqual(["time", "checks", "changes", "used"]);
    expect([a!.rows[1]!.big, b!.rows[1]!.big]).toEqual(["The check passed", "1 check failed"]);
    expect(b!.rows[1]!.checks).toMatchObject([{ name: "tests", detail: "tests failed" }]);
  });
  it("says what is not known, and never as nothing", () => {
    const [a, b] = comparedResults(compared({}, { diff: null, usage: null, durationMs: null, tests: { passed: 4, failed: 1 } }, { state: "FAILED", branch: null, diff: null }), [], []);
    expect(a!.rows.map(r => r.big)).toEqual(["Time not known", "Not checked", "Changes not known", "Tokens not reported"]);
    expect(a!.rows[1]!.sub).toBe("Its own tests: 4 passed, 1 failed");
    expect(b!.unfinished).toBe("It did not finish its work.");
  });
  it("keeps two results of the same agent apart", () => {
    const twice = compared({}, { assistantId: "work-claude" });
    expect(comparedResults(twice, [], []).map(r => r.name)).toEqual(["work-claude", "personal-claude"]);
  });
});

describe("what sets them apart", () => {
  const apart = (c: Comparison, e = events) => differences(c, comparedResults(c, runs, e));
  it("names the checks first, then the files, then the time", () => {
    const c = compared({}, {}, { durationMs: 120_000, diff: { diffStat: "", changedFiles: ["src/a.ts", "test/b.test.ts"], insertions: 1, deletions: 1 } });
    expect(apart(c)).toEqual(["Only Codex passed the checks.", "Only Claude changed b.test.ts.", "Codex was 1 min faster."]);
  });
  it("is silent about what is alike, close or not known", () => {
    expect(apart(compared({}, {}, { durationMs: 63_000 }), [])).toEqual([]);
    expect(apart(compared({}, { diff: null, durationMs: null }, {}), [])).toEqual([]);
  });
});

describe("the choice", () => {
  it("has a button for each result while the mission waits, and says what becomes of the other one", () => {
    const page = html(compared(), true);
    expect(page.match(/<button[^>]*compared-keep[^>]*>[^<]*/g)?.map(b => b.split(">")[1])).toEqual(["Keep Codex&#x27;s result", "Keep Claude&#x27;s result"]);
    expect(page).toContain("The other one stays on its own branch");
    expect(html(compared(), false)).not.toContain("compared-keep");
  });
  it("marks the kept one, and does not claim a merge that did not happen", () => {
    const decided = { winnerRunId: "r1", decidedBy: "user", mergedRef: "abcdef1234", at: "" };
    const c = compared({ decided }, { outcome: "winner" }, { outcome: "rejected" });
    expect(comparedHeadline(c, comparedResults(c, runs, events))).toEqual({ title: "You kept Codex's result.", note: "It is merged into this mission's branch. The other one is still on its own branch." });
    expect(html(c, true)).not.toContain("compared-keep");
    expect(html(c, true)).toContain("Not kept");
    const not = compared({ decided: { ...decided, decidedBy: "race", mergedRef: null } }, { outcome: "winner" }, { outcome: "rejected" });
    expect(comparedHeadline(not, comparedResults(not, runs, events))).toEqual({ title: "Codex finished first, so its result was kept.", note: "It was not merged, so it is still on its own branch." });
  });
});
