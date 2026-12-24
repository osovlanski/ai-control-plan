import { describe, expect, it } from "vitest";
import { badgeTarget, needsYouCounts, schedulerSummary } from "./NeedsYouBadge.js";
import { askedAt, nextStep } from "./MissionShell.js";
import { renderToStaticMarkup } from "react-dom/server";
import { NeedsYouRow } from "./NeedsYouRow.js";
import type { Mission } from "../board/execution.js";

const mission = (id: string, state: string, stage?: string): Mission => ({
  id, goal: `Goal ${id}`, state, phase: null, profile: "default", repoPath: null, createdAt: "", updatedAt: "",
  ...(stage ? { stage: { value: stage, rule: "test" } } : {}),
});

describe("needs-you badge", () => {
  it("counts by the plane's task stage, not by task state", () => {
    // A RUNNING task whose session awaits approval is needs-you by stage; a RUNNING task the plane
    // calls verifying is still work in flight; queued and done are neither.
    const counts = needsYouCounts([
      mission("a", "RUNNING", "needs-you"), mission("b", "RUNNING", "working"), mission("c", "RUNNING", "verifying"),
      mission("d", "WAITING_RESOURCE", "queued"), mission("e", "COMPLETED", "done"),
    ]);
    expect(counts.needsYou.map(t => t.id)).toEqual(["a"]);
    expect(counts.running.map(t => t.id)).toEqual(["b", "c"]);
  });

  it("falls back to the Overview grouping only on a plane that publishes no stage", () => {
    const counts = needsYouCounts([mission("a", "WAITING_INPUT"), mission("b", "ROUTING"), mission("c", "CREATED")]);
    expect(counts.needsYou.map(t => t.id)).toEqual(["a"]);
    expect(counts.running.map(t => t.id)).toEqual(["b"]);
  });

  it("opens the one mission that needs you, else the one running, else the grouped Overview", () => {
    const one = needsYouCounts([mission("AG 1", "RUNNING", "needs-you"), mission("b", "RUNNING", "working")]);
    expect(badgeTarget(one).href).toBe("#/shell/AG%201");
    const two = needsYouCounts([mission("a", "WAITING_INPUT", "needs-you"), mission("b", "LIMIT_PAUSED", "needs-you")]);
    expect(badgeTarget(two).href).toBe("#/overview");
    expect(badgeTarget(needsYouCounts([mission("r", "RUNNING", "working")])).href).toBe("#/shell/r");
    expect(badgeTarget(needsYouCounts([])).href).toBe("#/overview");
  });

  it("moves the scheduler counts into one summary line", () => {
    const base = { lastTick: null, probesEnabled: false, probes: [] };
    expect(schedulerSummary({ ...base, enabled: true, armed: false, dueConditions: 0, openDispatches: 2 })).toBe("Scheduler idle · 0 due · 2 open");
    expect(schedulerSummary({ ...base, enabled: false, armed: false, dueConditions: 0, openDispatches: 0 })).toBe("Scheduler disabled · 0 due · 0 open");
    expect(schedulerSummary("unavailable")).toBe("Scheduler status unavailable");
    expect(schedulerSummary(null)).toBe("Reading scheduler");
  });
});

describe("mission wording", () => {
  it("says the next step in plain words and keeps unknown states as their label", () => {
    expect(nextStep("AWAITING_APPROVAL", "Approval required")).toBe("Waiting for your approval");
    expect(nextStep("SOMETHING_NEW", "Something new")).toBe("Something new");
  });

  it("dates the ask: time today, date and time otherwise, nothing when unknown", () => {
    const now = new Date(2026, 11, 15, 16, 0);
    expect(askedAt(new Date(2026, 11, 15, 14, 20).toISOString(), now)).toMatch(/2:20/);
    expect(askedAt(new Date(2026, 11, 14, 14, 20).toISOString(), now)).toMatch(/14.*2:20|2:20.*14/);
    expect(askedAt("", now)).toBe("");
    expect(askedAt("not a date", now)).toBe("");
  });
});

describe("Missions needs-you row", () => {
  const row = (tasks: Mission[], over: { loading?: boolean; error?: string | null } = {}) =>
    renderToStaticMarkup(<NeedsYouRow tasks={tasks} loading={over.loading ?? false} error={over.error ?? null} />);

  it("renders nothing while nothing needs you, while reading, or after a failed read", () => {
    expect(row([mission("a", "RUNNING", "working"), mission("b", "COMPLETED", "done")])).toBe("");
    expect(row([mission("a", "AWAITING_APPROVAL", "needs-you")], { loading: true })).toBe("");
    expect(row([mission("a", "AWAITING_APPROVAL", "needs-you")], { error: "boom" })).toBe("");
  });

  it("names the first mission, what it waits for and a way in, with no count when it is the only one", () => {
    const html = row([mission("b", "RUNNING", "working"), mission("AG 1", "AWAITING_APPROVAL", "needs-you")]);
    expect(html).toContain('aria-label="Needs you"');
    expect(html).toContain("Waiting for your approval");
    expect(html).toContain("status-dot status-waiting");
    expect(html).toContain("<strong dir=\"auto\" title=\"Goal AG 1\">Goal AG 1</strong>");
    expect(html).toContain('href="#/shell/AG%201"');
    expect(html).toContain(">Review</a>");
    expect(html).not.toContain("more</a>");
  });

  it("sorts by the plane stage like the badge and sends the rest to Overview", () => {
    const html = row([mission("a", "WAITING_INPUT", "needs-you"), mission("b", "RUNNING", "needs-you"), mission("c", "LIMIT_PAUSED", "needs-you"),
      mission("d", "WAITING_INPUT", "queued")]);
    expect(html).toContain("Waiting for your answer");
    // A needs-you mission whose effective state names no wait still reads as needs you, never as running.
    expect(row([mission("x", "RUNNING", "needs-you")])).toContain(">Needs you</span>");
    expect(html).toContain('href="#/shell/a"');
    expect(html).toMatch(/href="#\/overview" aria-label="2 more missions need you. Open Overview">\+2 more</);
  });
});
