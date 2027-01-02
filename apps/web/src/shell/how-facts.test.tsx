import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { RoutingExplanation, TaskDetail, TaskEvent, VerificationView } from "../api.js";
import { HowItGotHere } from "./HowItGotHere.js";
import { agentWhy, howRows, modelLine, runRoom, whyLine } from "./how-facts.js";

const at = (s: number) => new Date(Date.UTC(2026, 11, 31, 12, 0, s)).toISOString();
const event = (seq: number, type: string, payload: unknown, run_id = "r1") => ({ run_id, seq, ts: at(seq), type, summary: "", payload }) as unknown as TaskEvent;
const run = (assistant_id: string, more: object = {}) => ({ id: "r1", assistant_id, state: "COMPLETED", started_at: at(0), ended_at: at(90),
  usage: { inputTokens: 40_000, outputTokens: 2_000, costUsd: 0.412 }, ...more }) as unknown as TaskDetail["runs"][number];
const identity = (requestedSelector: string | null, resolvedModelId: string | null) => ({ requestedSelector, resolvedModelId, resolvedSource: "x", servingProvider: null });
const candidate = (assistantId: string, usedPercent?: number, passedFilters = true) => ({ assistantId, passedFilters, filterFailures: [], ...(usedPercent === undefined ? {} : { quota: { usedPercent } }) });
const decided = (ruleFired: string, candidates: object[], more: object = {}) => ({ chosen: "personal-codex", explanation: { ruleFired, candidates, ...more } as unknown as RoutingExplanation });
const quota = (window: string, usedPercent: number) => ({ quota: [{ window, usedPercent }] });

describe("why this agent", () => {
  const both = [candidate("personal-codex", 20), candidate("personal-claude", 60)];
  it("says who chose, and claims a measurement only when there is one", () => {
    expect(agentWhy(decided("user-override", both, { userOverride: "personal-codex" }))).toBe("You chose Codex.");
    expect(agentWhy(decided("auto: observed quota headroom first", both))).toBe("Codex had the most of its limit left.");
    expect(agentWhy(decided("auto: observed quota headroom first", [candidate("personal-codex", 20), candidate("personal-claude")]))).toBe("Agentic OS chose Codex.");
    expect(agentWhy(decided("fastest: no latency telemetry yet, first eligible by stable order", both))).toBe("Agentic OS chose Codex.");
    expect(agentWhy(decided("fastest: lowest median run time (4s over 3 runs)", both))).toBe("Codex has been the fastest here.");
    expect(agentWhy(decided("a later rule", both))).toBe("Agentic OS chose Codex.");
    expect(agentWhy(decided("auto: x", [candidate("personal-codex", 20), candidate("personal-claude", 60, false)]))).toBe("Only Codex could take it.");
    expect(agentWhy({ ...decided("no-eligible-candidate", both), chosen: null })).toBe("No agent could take this mission.");
  });
});

describe("the model line", () => {
  it("never says that a model ran when the agent did not report it", () => {
    expect(modelLine(run("personal-codex", { modelIdentity: identity("gpt-6.2-sol", null) }), "Unknown")).toEqual({ text: "Asked for gpt-6.2-sol", note: "Codex didn't say which model ran." });
    expect(modelLine(run("personal-codex", { ended_at: null, modelIdentity: identity("gpt-6.2-sol", null) }), "Unknown")).toEqual({ text: "Asked for gpt-6.2-sol" });
    expect(modelLine(run("personal-codex"), "Unknown")).toEqual({ text: "", note: "Codex didn't say which model ran." });
  });
  it("says the size of the task once, beside the model's name", () => {
    expect(whyLine({ short: "Small, low-risk task, so it runs on Sonnet.", detail: "It changes only text." })).toBe("Chosen for a small, low-risk task.");
    expect(whyLine({ short: "Normal task, so gpt-6.2-sol was asked for.", detail: "" })).toBe("Chosen for a normal task.");
    expect(whyLine({ short: "Normal task, so it stays on Claude's default model, Opus.", detail: "" })).toBe("Normal task, so it stays on Claude's default model, Opus.");
    expect(whyLine(null)).toBeNull();
  });
  it("names the model that ran, and the one asked for only when it is another one", () => {
    expect(modelLine(run("personal-claude", { modelIdentity: identity("opus[1m]", "claude-opus-9-9") }), "Unknown").note).toBeUndefined();
    expect(modelLine(run("personal-claude", { modelIdentity: identity("sonnet", "claude-opus-9-9") }), "Unknown").note).toBe("Asked for Sonnet.");
  });
});

describe("the lines", () => {
  const events = [event(1, "usage.updated", quota("codex.secondary", 12)), event(2, "limit.approaching", quota("codex.secondary", 91)),
    event(3, "usage.updated", quota("codex.primary", 40)), event(4, "usage.updated", quota("five_hour", 99), "another-run")];
  const rows = (more: object = {}, verification: VerificationView | null = null, finished = true) =>
    howRows({ detail: { runs: [run("personal-codex", more)] }, events, finished, verification });
  it("reads what is left from this run's own events only, the newest of each limit", () => {
    expect(runRoom(events, "r1").windows.map(w => [w.id, w.left])).toEqual([["codex.secondary", 9], ["codex.primary", 60]]);
    expect(rows().at(-1)).toMatchObject({ id: "left", big: "9% left", sub: "Second limit, when it ended", tone: "wait" });
  });
  it("leaves out what nobody recorded", () => {
    expect(rows().map(r => r.id)).toEqual(["time", "used", "left"]);
    expect(howRows({ detail: { runs: [run("personal-codex", { usage: null })] }, events: [], finished: true, verification: null }).map(r => r.id)).toEqual(["time"]);
    expect(howRows({ detail: { runs: [] }, events: [], finished: false, verification: null })).toEqual([]);
    expect(rows()[1]).toMatchObject({ big: "42.0k tokens", sub: "About $0.41" });
  });
  it("keeps every check that did not pass, with what it said", () => {
    const check = (name: string, status: string, required = true) => ({ name, status, passed: status === "passed", required, summary: `${name} said so` });
    const verification = { passed: false, checks: [check("tests", "failed"), check("lint", "passed"), check("docs", "failed", false), check("e2e", "blocked")] } as unknown as VerificationView;
    const row = rows({}, verification)[1]!;
    expect(row).toMatchObject({ id: "checks", big: "2 checks failed", tone: "bad" });
    expect(row.checks!.map(c => [c.name, c.label, c.detail])).toEqual([["tests", "failed", "tests said so"], ["docs", "failed, not required", "docs said so"], ["e2e", "blocked", "e2e said so"]]);
  });
  it("shows the queue and explains skipped restricted-user checks without claiming a pass", () => {
    const queued = howRows({ detail: { runs: [run("personal-codex")], verification: { sessionId: "r1", runState: "claimed" } as never },
      events: [event(1, "phase", { note: "checks_waiting" })], verification: null, finished: false });
    expect(queued[1]).toMatchObject({ big: "Waiting for a turn" });
    expect(rows({}, { passed: true, checks: [{ name: "tests", passed: false, required: false, status: "skipped",
      summary: "skipped (repository commands never run as the plane user for an agent task; acceptance runs them isolated)" }] })[1])
      .toMatchObject({ big: "Checks weren’t run", sub: "This mission ran as the restricted user" });
  });
  it("draws the same lines for every agent", () => {
    const shape = (id: string, name: string) => renderToStaticMarkup(<HowItGotHere detailsHref="#/missions/m" onClose={() => {}} failure={null} rows={rows()}
      agents={[{ id, name, model: { text: "A model" }, why: "Chosen for a normal task.", chosen: `You chose ${name}.` }]} />).replaceAll(name, "Agent");
    expect(shape("a", "Codex")).toBe(shape("b", "Claude"));
    expect(shape("a", "Codex")).not.toMatch(/personal-|>r1</);
  });
  it("puts a failure first, with the recorded words", () => {
    const html = renderToStaticMarkup(<HowItGotHere detailsHref="#" onClose={() => {}} rows={rows()} agents={[]} failure={{ short: "It failed. It stopped.", detail: "exit 137" }} />);
    expect(html).toContain("exit 137");
    expect(html.indexOf("It failed.")).toBeLessThan(html.indexOf("tokens"));
  });
});
