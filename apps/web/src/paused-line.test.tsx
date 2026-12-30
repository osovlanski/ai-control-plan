import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { TaskWait } from "./api.js";
import type { Mission } from "./board/execution.js";
import { nextStep, pausedLine } from "./orbital.js";
import { EMPTY_PREFS, historyView } from "./shell/historyPrefs.js";
import { MissionHistory } from "./shell/MissionHistory.js";
import { pausedSummary } from "./shell/MissionsHome.js";

const now = new Date(2026, 11, 30, 12, 0);
const at = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute).toISOString();
const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const blocker = (assistantId: string, kind = "provider-reset") => ({ assistantId, kind, reason: "quota exhausted", source: "runtime-probe", observedAt: at(30, 11), resetProvenance: "provider-reported", scope: {} });
const wait = (over: Partial<TaskWait> = {}): TaskWait => ({ generation: 1, state: "active", kind: "quota", reason: "Quota retry; revalidation required",
  notBefore: at(30, 14, 5), autoWakes: 0, blockers: [blocker("claude-main")], ...over });
const say = (over: Partial<Parameters<typeof pausedLine>[0]> = {}) => {
  const p = pausedLine({ state: "WAITING_RESOURCE", wait: wait(), ...over }, now);
  return p && `${p.lead} ${p.rest}`;
};
const mission = (id: string, over: Partial<Mission> = {}): Mission => ({ id, goal: `Goal ${id}`, state: "WAITING_RESOURCE", phase: null, profile: "default",
  repoPath: null, createdAt: "", updatedAt: at(30, 11), wait: wait(), ...over });

describe("a mission paused at a limit", () => {
  it("names the agent and the time, with the day when it is not today", () => {
    expect(say()).toBe(`Claude is at its limit. It continues by itself at ${clock(at(30, 14, 5))}.`);
    expect(say({ wait: wait({ notBefore: at(31, 8) }) })).toContain(`by itself tomorrow at ${clock(at(31, 8))}.`);
    expect(say({ wait: wait({ notBefore: new Date(2027, 0, 3, 8).toISOString() }) })).toMatch(/by itself on (Jan 3|3 Jan) at /);
    expect(pausedLine({ state: "WAITING_RESOURCE", wait: wait() }, now)?.row).toBe(`Continues at ${clock(at(30, 14, 5))}`);
  });
  it("names every agent at its limit, once, and not one that only needs a sign-in", () => {
    expect(say({ wait: wait({ blockers: [blocker("claude-main"), blocker("claude-main"), blocker("codex-main")] }) })).toMatch(/^Claude and Codex are at their limits\. It continues/);
    expect(say({ wait: wait({ blockers: [blocker("claude-main"), blocker("codex-main", "intervention-required")] }) })).toMatch(/^Claude is at its limit\./);
    expect(say({ wait: wait({ blockers: [] }) })).toMatch(/^It waits for a usage limit to reset\./);
  });
  it("does not call an outage a limit", () => {
    expect(say({ wait: wait({ blockers: [blocker("claude-main", "transient-unavailable")] }) })).toMatch(/^Claude is not available right now\. It continues/);
  });
  it("never shows a time in the past, nor promises to continue while scheduling is off", () => {
    expect(say({ wait: wait({ notBefore: at(30, 11, 59) }) })).toBe("Claude is at its limit. It should continue any minute.");
    expect(say({ wait: wait({ notBefore: now.toISOString() }) })).toContain("any minute");
    expect(say({ schedulerEnabled: false })).toBe("Claude is at its limit. Scheduling is off, so it does not continue by itself.");
  });
  it("covers unattended work that waits for its own agent on a time wait", () => {
    const own = wait({ kind: "time", blockers: [], reason: "claude-main hit a limit; resuming on claude-main after its cooldown",
      history: [{ at: at(30, 11), actor: "failover", outcome: "reparked", reason: "same-assistant quota resume" }] });
    expect(say({ wait: own })).toMatch(/^Claude is at its limit\. It continues by itself at /);
    expect(say({ wait: wait({ kind: "time", reason: "no_candidate" }) })).toMatch(/^Claude is at its limit\./);
  });
  it("says that it needs you when nothing is scheduled", () => {
    expect(say({ state: "LIMIT_PAUSED", wait: null, assistant: "claude-main" })).toBe("Claude is at its limit and nothing is scheduled, so this one needs you.");
    expect(say({ state: "LIMIT_PAUSED", wait: wait({ state: "consumed" }) })).toContain("nothing is scheduled");
    expect(say({ state: "WAITING_INPUT", pauseKind: "limit", wait: null, assistant: "claude-main" })).toContain("nothing is scheduled, so this one needs you");
  });
  it("says that it tried and stopped after the last automatic try", () => {
    const over = wait({ state: "expired", autoWakes: 3 });
    expect(say({ state: "WAITING_INPUT", pauseKind: "limit", wait: over })).toBe("Claude is still at its limit after 3 tries. Nothing is scheduled now, so this one needs you.");
    expect(say({ state: "WAITING_INPUT", pauseKind: "no_candidate", wait: { ...over, autoWakes: 1 } })).toMatch(/^Claude was at its limit, and no agent could continue it after 1 try\. Nothing/);
    expect(say({ state: "WAITING_INPUT", pauseKind: "no_candidate", wait: { ...over, blockers: [] } })).toMatch(/^No agent could continue it after 3 tries\./);
    // A used-up wait stays on the record: a later pause for another reason is not about it.
    expect(say({ state: "WAITING_INPUT", pauseKind: "verification_failed", wait: over })).toBeNull();
  });
  it("leaves every other wait and state alone", () => {
    expect(say({ wait: wait({ kind: "time", reason: "Scheduled", blockers: [] }) })).toBeNull();
    for (const kind of ["dependency", "resource"] as const) expect(say({ wait: wait({ kind }) })).toBeNull();
    for (const state of ["RUNNING", "COMPLETED", "WAITING_INPUT", "CREATED"]) expect(say({ state })).toBeNull();
    expect(nextStep({ state: "WAITING_RESOURCE", wait: wait({ notBefore: "2020-01-01T00:00:00.000Z" }) })).toBe("Claude is at its limit. It should continue any minute.");
  });
});

describe("paused missions in the list and on Home", () => {
  it("puts them in their own group, with the time on the row", () => {
    const tasks = [mission("a", { wait: wait({ notBefore: "2020-01-01T00:00:00.000Z" }) }), mission("b", { state: "COMPLETED", wait: undefined })];
    expect(historyView(tasks, EMPTY_PREFS, false, now).groups.map(g => [g.key, g.rows.map(r => r.task.id)])).toEqual([["paused", ["a"]], ["today", ["b"]]]);
    const html = renderToStaticMarkup(<MissionHistory tasks={tasks} loading={false} error={null} workspace="t" />);
    expect(html).toContain("Continues any minute");
    expect(renderToStaticMarkup(<MissionHistory tasks={tasks} loading={false} error="boom" workspace="t" />)).not.toContain("Continues any minute");
  });
  it("sums them up in one sentence", () => {
    const t = clock(at(30, 14, 5));
    expect(pausedSummary([mission("a"), mission("b")], now)).toBe(`Two missions wait for Claude and continue by themselves at ${t}.`);
    expect(pausedSummary([mission("a")], now)).toBe(`One mission waits for Claude and continues by itself at ${t}.`);
    expect(pausedSummary([mission("a", { wait: wait({ notBefore: at(30, 16), blockers: [blocker("codex-main")] }) }), mission("b")], now))
      .toBe(`Two missions wait for Claude and Codex and continue by themselves, the first at ${t}.`);
    expect(pausedSummary([mission("a", { wait: wait({ notBefore: at(30, 9) }) })], now)).toBe("One mission waits for Claude and should continue any minute.");
    expect(pausedSummary([mission("a", { state: "RUNNING" }), mission("b", { schedulerEnabled: false })], now)).toBe("");
  });
});
