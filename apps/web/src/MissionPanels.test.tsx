import { createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { SessionDetail, SessionSummary, TaskDetail, TaskEvent } from "./api.js";
import { AgentPanel, ChangesPanel, ChecksPanel, SetupPanel, TimePanel, UsagePanel } from "./MissionPanels.js";
import { limitRows, tokensRow } from "./shell/how-facts.js";
import { plainEstimate } from "./TaskEstimate.js";

type Run = TaskDetail["runs"][number];
const at = "2030-01-01T10:00:00.000Z", end = "2030-01-01T10:05:00.000Z";
const run = (over: Partial<Run> = {}) => ({ id: "r1", assistant_id: "personal-codex", state: "COMPLETED", started_at: at, ended_at: end, usage: { inputTokens: 46100, outputTokens: 2100 }, modelIdentity: null, ...over }) as Run;
const event = (seq: number, type: string, payload: unknown = null, summary = "") => ({ run_id: "r1", seq, ts: at, type, summary, payload, assistant_id: "personal-codex" }) as unknown as TaskEvent;
const routing = (chosen: string) => [{ chosen, at: "2030-01-01T09:59:00.000Z", explanation: { ruleFired: "auto: config preference order", candidates: [{ assistantId: "personal-codex", passedFilters: true, filterFailures: [] }, { assistantId: "personal-claude", passedFilters: true, filterFailures: [] }] } }] as never;
/** What is on the page before anything is opened. */
const closed = (html: string) => html.replace(/<details(?![^>]* open)[^>]*><summary>([^<]*)<\/summary>.*?<\/details>/gs, " [$1] ");
const text = (html: string) => closed(html).replace(/<[^>]+>/g, " ").replaceAll("&#x27;", "'").replace(/\s+/g, " ").trim();

describe("what opens under a tile says the plain part first and folds the record", () => {
  it("Time: where it went, and the log closed once the mission finished", () => {
    const panel = (finished: boolean) => renderToStaticMarkup(<TimePanel spent={[{ kind: "Reading", ms: 60_000, share: 1 }]} finished={finished} logRef={createRef()}
      events={[event(1, "tool.started", null, "Read a.ts"), event(2, "tool.failed", null, "No such file")]} schedulerEvents={[]} />);
    expect(text(panel(true))).toBe("Reading 1 min [Everything it did · 2 events]");
    expect(panel(false)).toMatch(/Read a\.ts.*tool\.started.*is-bad.*No such file.*tool\.failed/s);
  });
  it("Changes: files by name, who decided what, and one line when nothing was recorded", () => {
    const progress = (over: object = {}) => ({ artifacts: { changedFiles: [] }, completed: [], remaining: [], decisions: [], constraints: [], ...over }) as unknown as TaskDetail["envelope"];
    const shown = text(renderToStaticMarkup(<ChangesPanel taskId="t" compared={null} progress={progress({ artifacts: { changedFiles: ["src/a.ts"] }, remaining: ["Try it"],
      decisions: [{ text: "Keep the name", madeBy: "agent:personal-claude", at }, { text: "No new files", madeBy: "user", at }] })} />));
    expect(shown).toBe("Files a.ts src/ Still to do Try it Decisions Keep the name by Claude No new files by you Open the full progress file");
    expect(text(renderToStaticMarkup(<ChangesPanel taskId="t" compared={null} progress={progress()} />))).toContain("No changes, decisions or open work were recorded.");
  });
  it("Usage: exact numbers under the round one, a line for each limit, and never a zero for what nobody reported", () => {
    expect(tokensRow([run()])).toMatchObject({ big: "48.2k tokens", sub: "46,100 in, 2,100 out" });
    expect(tokensRow([run({ usage: { inputTokens: 10, costUsd: .4712 } })])).toMatchObject({ big: "10 tokens", sub: "10 in. About $0.4712" });
    expect(tokensRow([run({ usage: null })])).toMatchObject({ big: "Tokens not reported" });
    const quota = event(3, "usage.updated", { quota: [{ window: "five_hour", usedPercent: 38 }, { window: "seven_day", usedPercent: 95 }] });
    expect(limitRows([quota], run()).map(r => [r.big, r.sub, r.tone])).toEqual([["62% left", "5-hour limit, when it ended", undefined], ["5% left", "Weekly limit, when it ended", "wait"]]);
    expect(limitRows([quota], run({ id: "other" }))).toEqual([]);
    const one = text(renderToStaticMarkup(<UsagePanel taskId="t" runs={[run()]} lastRun={run()} events={[]} refreshKey="" />));
    expect(one).toBe("Used 48.2k tokens 46,100 in, 2,100 out [Context and limits] [Estimate for another run]");
  });
  it("Agent: the same lines for every agent, with a model that was only asked for said so", () => {
    const panel = (id: string, modelIdentity: object) => text(renderToStaticMarkup(<AgentPanel taskId="t" runs={[run({ assistant_id: id, modelIdentity: modelIdentity as never })]} lastRun={run({ assistant_id: id, modelIdentity: modelIdentity as never })}
      routing={routing(id)} events={[]} handoffs={[]} unavailable={false} readFailed={false} refreshKey="" />));
    const codex = panel("personal-codex", { requestedSelector: "gpt-6.2-sol", requestedSource: "default", resolvedModelId: null, resolvedSource: "unknown", servingProvider: null });
    expect(codex).toMatch(/^Codex Asked for gpt-6\.2-sol Codex didn't say which model ran\..*Agentic OS chose Codex\. Claude could also have run it\. \[How it was chosen\] \[Where each run started from\]$/);
    const claude = panel("personal-claude", { requestedSelector: "opus", requestedSource: "default", resolvedModelId: "claude-opus-5-6", resolvedSource: "provider", servingProvider: null });
    expect(claude).toMatch(/^Claude Opus 5\.6 .*Agentic OS chose Claude\. Codex could also have run it\./);
  });
  it("Agent: who handed the work to whom, and before a run who will do it", () => {
    const base = { taskId: "t", events: [], unavailable: false, readFailed: false, refreshKey: "" } as const;
    const handed = text(renderToStaticMarkup(<AgentPanel {...base} runs={[run()]} lastRun={run()} routing={[]} handoffs={[{ id: "h", trigger: "quota", at, from_assistant: "personal-claude", to_assistant: "personal-codex" }]} />));
    expect(handed).toContain("Handed over Claude → Codex Its limit ran out quota");
    expect(text(renderToStaticMarkup(<AgentPanel {...base} runs={[]} lastRun={undefined} routing={[]} handoffs={[]} />))).toMatch(/^Not chosen yet/);
  });
  it("Checks: what each check said, then the runs with their ids, and the chosen run's whole record", () => {
    const verification = { passed: false, checks: [{ checkId: "t", name: "tests", required: true, passed: false, status: "failed", summary: "1 failed" }] } as never;
    const session = { sessionId: "es_1", assistantId: "personal-codex", sessionState: "TIMED_OUT", state: "ENDED_ERROR", attempt: 2, cancelRequested: true } as SessionSummary;
    const detail = { ...session, approvals: [], audit: [{ seq: 1, type: "session.settled", summary: "ended by the plane" }], correlation: null, result: { outcome: "timed_out", enforcement: { tools: "native", budget: "observed", isolation: "worktree" }, verification: null } } as unknown as SessionDetail;
    const panel = (finished: boolean) => renderToStaticMarkup(<ChecksPanel verification={verification} reviews={null} sessions={[session]} session={detail} finished={finished} onOpen={() => {}}
      requestOf={() => undefined} busy={false} answering={null} onRespond={() => {}} />);
    expect(text(panel(true))).toBe("failed tests 1 failed [Runs · 1]");
    const open = text(panel(false));
    for (const kept of ["Codex Ran out of time", "you asked it to stop", "es_1 · TIMED_OUT (ENDED_ERROR) · attempt 2", "timed_out", "tools native, budget observed, isolation worktree", "ended by the plane session.settled"]) expect(open).toContain(kept);
  });
  it("Setup: the repository by name with its whole path, and the saved points in plain words", () => {
    const shown = text(renderToStaticMarkup(<SetupPanel taskId="t" repo="/srv/billing" branch="aos/a" composition={null} saved={[{ id: "c", reason: "pre_verification", at, gitRef: "9ccfd6d1c0" }]} />));
    expect(shown).toMatch(/^billing \/srv\/billing Branch aos\/a Saved points Before the checks .* 9ccfd6d1 See what another agent would receive$/);
    expect(text(renderToStaticMarkup(<SetupPanel taskId="t" repo={null} branch={null} composition={null} saved={[]} />))).toBe("No repository Saved points None yet.");
  });
});

describe("the estimate in plain lines", () => {
  const estimate = (over: object = {}, action = "run-now") => ({ estimate: { durationMs: { range: { low: 120_000, typical: 260_000, high: 540_000 } }, tokens: { input: { low: 1, typical: 52_000, high: 2 }, output: { low: 1, typical: 3_900, high: 2 } },
    confidence: "medium", evidence: { sampleSize: 6 }, ...over }, recommendation: { action, startAt: null } }) as never;
  it("says about how long and how much, from how many runs", () => {
    expect(plainEstimate(estimate()).map(r => [r.big, r.sub])).toEqual([["About 4 min", "Between 2 min and 9 min"], ["About 56k tokens", "From 6 earlier runs, medium confidence"]]);
  });
  it("says what is not known, and when it would wait", () => {
    const rows = plainEstimate(estimate({ durationMs: { range: null }, tokens: { input: null, output: null }, confidence: "unknown", evidence: { sampleSize: 0 } }, "wait-for-quota-reset"));
    expect(rows.map(r => [r.big, r.sub])).toEqual([["Time not known", "No earlier run to tell from"], ["Tokens not known", ""], ["Wait for the quota reset", ""]]);
  });
});
