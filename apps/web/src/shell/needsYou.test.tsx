import { describe, expect, it } from "vitest";
import { badgeTarget, needsYouCounts, schedulerSummary } from "./NeedsYouBadge.js";
import { askedAt, nextStep } from "./MissionShell.js";
import { renderToStaticMarkup } from "react-dom/server";
import { MissionsHome, homeHeadline } from "./MissionsHome.js";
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

describe("Missions home", () => {
  const home = (tasks: Mission[], over: { loading?: boolean; error?: string | null } = {}) =>
    renderToStaticMarkup(<MissionsHome tasks={tasks} loading={over.loading ?? false} error={over.error ?? null} active workspace="test" onChanged={() => {}} />);

  it("says one thing, and never that all is clear before a good read", () => {
    const say = (over: Partial<Parameters<typeof homeHeadline>[0]>) => homeHeadline({ loading: false, error: null, total: 3, needs: 0, results: 0, ...over });
    expect(say({ needs: 1, results: 4 })).toBe("One thing needs you.");
    expect(say({ needs: 2 })).toBe("Two things need you.");
    expect(say({ needs: 12 })).toBe("12 things need you.");
    expect(say({ results: 1 })).toBe("One new result.");
    expect(say({})).toBe("All clear.");
    expect(say({ total: 0 })).toBe("What are we working on?");
    expect(say({ loading: true, needs: 1 })).toBe("Reading missions…");
    expect(say({ error: "boom", needs: 1 })).toBe("Missions can't be read.");
  });

  it("shows no card while nothing waits, while reading, or after a failed read", () => {
    const quiet = home([mission("a", "RUNNING", "working"), mission("b", "RUNNING", "working")]);
    expect(quiet).toContain("All clear.");
    expect(quiet).toContain("2 missions are running.");
    expect(quiet).not.toContain("<section");
    expect(home([mission("a", "AWAITING_APPROVAL", "needs-you")], { loading: true })).not.toContain("<section");
    const failed = home([mission("a", "AWAITING_APPROVAL", "needs-you")], { error: "boom" });
    expect(failed).not.toContain("<section");
    expect(failed).toContain('role="alert"');
  });

  it("puts the first mission that waits on the card, by the plane stage like the badge, and names the next", () => {
    const html = home([mission("b", "RUNNING", "working"), mission("AG 1", "AWAITING_APPROVAL", "needs-you"),
      mission("c", "LIMIT_PAUSED", "needs-you"), mission("d", "WAITING_INPUT", "queued")]);
    expect(html).toContain("Two things need you.");
    expect(html).toContain('aria-label="Needs you"');
    expect(html).toContain("Waiting for your approval");
    expect(html).toContain('<h2 dir="auto" title="Goal AG 1">Goal AG 1</h2>');
    expect(html).toContain('href="#/shell/AG%201"');
    expect(html).toContain('<strong dir="auto">Goal c</strong>');
    // A needs-you mission whose effective state names no wait still reads as needs you, never as running.
    const unnamed = home([mission("x", "RUNNING", "needs-you")]);
    expect(unnamed).toContain("</span>Needs you</p>");
    expect(unnamed).not.toContain("shell-home-then");
  });
});
