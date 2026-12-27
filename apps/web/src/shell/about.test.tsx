import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { Assistant, AssistantScore, SchedulerStatus } from "../api.js";
import type { Mission } from "../board/execution.js";
import { About } from "./About.js";
import { LiveView } from "./AboutLive.js";
import { SCOPE, createdPerDay, outcomeRows, quotaRows, scopeSummary, stateBreakdown } from "./about-data.js";

const now = new Date(2026, 8, 6, 12);
const at = (daysAgo: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo, 9).toISOString();
const mission = (id: string, state: string, daysAgo = 0, extra: Partial<Mission> = {}): Mission => ({
  id, goal: id, state, phase: null, profile: "auto", repoPath: null, createdAt: at(daysAgo), updatedAt: at(daysAgo), ...extra,
});
const assistant = (id: string, limits?: Array<{ window: string; usedPercent: number }>, auth = "ok"): Assistant => ({
  id, provider: "fake", enabled: true, manifestUpdatedAt: null,
  manifest: { core: { models: [], canResume: false, canMcp: false, supportsMidRunInput: false, reportsUsage: false, reportsLimits: !!limits,
    execution: { shell: false, filesystem: false, web: "none" }, auth: { state: auth }, ...(limits ? { limits } : {}) }, providerDetail: {} },
});

describe("About data", () => {
  it("buckets missions by effective state, so an approval wait inside a running task needs you", () => {
    const counts = stateBreakdown([
      mission("a", "COMPLETED"), mission("b", "COMPLETED"), mission("c", "FAILED"), mission("d", "WAITING_INPUT"),
      mission("e", "RUNNING", 0, { execution: { awaitingApproval: true, assistants: [], verified: true } }),
      mission("f", "RUNNING", 0, { execution: { awaitingApproval: false, assistants: ["x"], verified: true } }),
      mission("g", "WAITING_RESOURCE"), mission("h", "CREATED"), mission("i", "CANCELLED"),
      mission("j", "RUNNING", 0, { execution: { awaitingApproval: false, assistants: [], verified: false } }),
    ]);
    expect(Object.fromEntries(counts.map(c => [c.id, c.count]))).toEqual({
      "needs-you": 2, running: 1, waiting: 1, ready: 1, completed: 2, failed: 1, other: 2,
    });
  });

  it("counts missions per local day in a 14-day window and keeps older ones out", () => {
    const { columns, outside } = createdPerDay([mission("a", "COMPLETED", 0), mission("b", "FAILED", 0), mission("c", "COMPLETED", 13),
      mission("d", "COMPLETED", 14), mission("e", "COMPLETED", 0, { createdAt: "not a date" })], now);
    expect(columns).toHaveLength(14);
    expect(columns.at(-1)).toMatchObject({ total: 2, buckets: { completed: 1, failed: 1 } });
    expect(columns[0]!.total).toBe(1);
    expect(outside).toBe(2);
  });

  it("reports no rate for an agent without samples instead of 0%", () => {
    const rows = outcomeRows([
      { assistantId: "quiet", runs: 0, successRate: 0, failovers: 0, errors: 0 },
      { assistantId: "busy", runs: 5, successRate: 0.8, testPassRate: 0.5, failovers: 1, errors: 0 },
    ] satisfies AssistantScore[]);
    expect(rows.map(r => r.assistantId)).toEqual(["busy", "quiet"]);
    expect(rows[1]).toMatchObject({ successRate: null, testPassRate: null });
    expect(rows[0]).toMatchObject({ successRate: 0.8, testPassRate: 0.5 });
  });

  it("clamps reported quota and marks a live cooldown", () => {
    const [row] = quotaRows([assistant("a", [{ window: "five_hour", usedPercent: 130 }])],
      [{ assistantId: "a", until: new Date(now.getTime() + 60_000).toISOString() }], now.getTime());
    expect(row).toMatchObject({ cooling: true, windows: [{ window: "five_hour", usedPercent: 100 }] });
  });

  it("summarises every scope area into exactly one bucket", () => {
    expect(scopeSummary().reduce((n, b) => n + b.count, 0)).toBe(SCOPE.length);
    expect(new Set(SCOPE.map(a => a.name)).size).toBe(SCOPE.length);
  });
});

const scheduler: SchedulerStatus = {
  enabled: true, armed: true, dueConditions: 2, openDispatches: 1, lastTick: null, probesEnabled: false, probes: [],
  resources: [{ resource: "cpu", capacity: 4, claimedUnits: 3, availableUnits: 1, waitingTaskIds: ["t1"], notReadyTaskIds: [] }],
};

describe("About V2 page", () => {
  it("opens on the four layers with one chosen, and leaves the long texts closed and the workspace unread", () => {
    const html = renderToStaticMarkup(<About />);
    expect(html).toContain("About Agentic OS. </span>Four layers.");
    for (const layer of ["Shell", "Kernel", "Drivers", "Services"]) expect(html).toContain(`<span>${layer}</span>`);
    expect(html.match(/aria-pressed="true"/g)).toHaveLength(2);
    expect(html).toContain('<h2 id="about-layer-name">Kernel</h2>');
    expect(html).toContain('Autopilot<span class="sr-only"> (Opt-in or gated)</span>');
    for (const fold of ["This workspace, live", "What is ready and what is planned", "Architecture"]) expect(html).toContain(fold);
    expect(html.match(/aria-expanded="false"/g)).toHaveLength(3);
    expect(html).not.toContain("16 areas");
    expect(html).not.toContain("Reading your workspace…");
  });

  it("draws live charts with text alternatives and says what it cannot read", () => {
    const html = renderToStaticMarkup(<LiveView now={now} loading={false} error={null} unavailable={[]} commit="0123456789abcdef"
      tasks={[mission("a", "COMPLETED"), mission("b", "WAITING_INPUT", 2)]}
      assistants={[assistant("fake-a", [{ window: "five_hour", usedPercent: 92 }]), assistant("fake-b", undefined, "expired")]} cooldowns={[]}
      scores={{ state: "ok", value: [{ assistantId: "fake-a", runs: 3, successRate: 2 / 3, failovers: 0, errors: 0 }] }}
      scheduler={{ state: "ok", value: scheduler }} />);
    expect(html).toContain('aria-label="2 missions: 1 needs you, 1 completed"');
    expect(html).toContain("2 missions created in the last 14 days");
    expect(html).toContain("<caption>Missions created per day by current state</caption>");
    expect(html).toContain("92% used");
    expect(html).toContain("about-tone-failed");
    expect(html).toContain("Not reported by this adapter.");
    expect(html).toContain("Sign-in expired");
    expect(html).toContain("67%");
    expect(html).toContain("No tests reported");
    expect(html).toContain("On · armed");
    expect(html).toContain("3 of 4");
    expect(html).toContain("<code>0123456789ab</code>");
    expect(html).toContain("Cost and tokens across missions.");
  });

  it("shows honest empty and unavailable states instead of zeros", () => {
    const html = renderToStaticMarkup(<LiveView now={now} loading={false} error={null} unavailable={["Provider discovery"]} commit={null}
      tasks={[]} assistants={[]} cooldowns={[]} scores={{ state: "unavailable" }} scheduler={{ state: "unavailable" }} />);
    expect(html).toContain("No missions yet.");
    expect(html).toContain("No missions created in the last 14 days.");
    expect(html).toContain("Provider discovery is unavailable right now.");
    expect(html).toContain("Telemetry is unavailable right now.");
    expect(html).toContain("Scheduler status is unavailable right now.");
    expect(html).toContain("carries no commit stamp");
    expect(html).not.toContain("0%");
  });
});
