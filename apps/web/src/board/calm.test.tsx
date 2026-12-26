import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { TaskSummary } from "../api.js";
import { CalmOverview } from "./CalmOverview.js";
import { LEGACY_VIEW_KEY, MODE_KEY, PANELS_KEY, readOverviewMode, readOverviewPanels, writeOverviewMode } from "./overviewMode.js";

const task = (id: string, state: string, goal = `Goal ${id}`): TaskSummary => ({
  id, goal, state, phase: null, profile: "auto", repoPath: null, createdAt: "2026-11-20T10:00:00.000Z", updatedAt: "2026-11-20T10:00:00.000Z",
});
const noop = vi.fn();
const render = (tasks: TaskSummary[], over: Partial<Parameters<typeof CalmOverview>[0]> = {}) =>
  renderToStaticMarkup(<CalmOverview tasks={tasks} current={tasks[0]} snapshot={null}
    loading={false} error={null} onSelect={noop} onOpen={noop} onNewMission={noop} {...over} />);

describe("Orbit's mission card", () => {
  it("names the one mission that needs a person and says how to act on it", () => {
    const html = render([task("AG-1", "WAITING_INPUT", "Harden the webhook"), task("AG-2", "COMPLETED")]);
    expect(html).toContain("Needs you");
    expect(html).toContain("Harden the webhook");
    expect(html).toContain("Review and decide");
  });
  it("offers a jump to the next mission that needs you without hiding the current one", () => {
    const html = render([task("AG-1", "RUNNING"), task("AG-2", "WAITING_INPUT"), task("AG-3", "LIMIT_PAUSED")]);
    expect(html).toContain("Watch this mission");
    expect(html).toContain("2 more missions need you");
  });
  it("does not claim an action before the first read", () => {
    const html = render([], { current: undefined, loading: true });
    expect(html).toContain("Reading your workspace…");
    expect(html).not.toContain("Describe a goal");
  });
  it("says so when the read failed and nothing was ever loaded", () => {
    const html = render([], { current: undefined, error: "503" });
    expect(html).toContain("Mission state unavailable");
    expect(html).not.toContain("Describe a goal");
  });
  it("invites the first goal on an empty workspace", () => {
    const html = render([], { current: undefined });
    expect(html).toContain("Your first mission starts here.");
    expect(html).toContain("Describe a goal");
  });
  it("labels a stale snapshot instead of passing it off as fresh", () => {
    expect(render([task("AG-1", "RUNNING")], { error: "boom" })).toContain("Last successful snapshot");
  });
});

describe("Overview view preference", () => {
  const store = (initial: Record<string, string> = {}) => {
    const data = new Map<string, string>(Object.entries(initial));
    return { data, getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) };
  };
  it("defaults to Orbit", () => expect(readOverviewMode(store())).toBe("orbit"));
  it("round-trips each view under one key", () => {
    const s = store();
    for (const mode of ["processes", "orbit"] as const) {
      writeOverviewMode(mode, s);
      expect(s.data.get(MODE_KEY)).toBe(mode);
      expect(readOverviewMode(s)).toBe(mode);
    }
  });
  it("opens Orbit for the two views it replaced, and Processes for the old Shell view", () => {
    for (const old of ["summary", "map"]) expect(readOverviewMode(store({ [MODE_KEY]: old }))).toBe("orbit");
    // A saved view wins over the older toggle.
    expect(readOverviewMode(store({ [MODE_KEY]: "map", [LEGACY_VIEW_KEY]: "shell" }))).toBe("orbit");
    const s = store({ [LEGACY_VIEW_KEY]: "shell" });
    expect(readOverviewMode(s)).toBe("processes");
    writeOverviewMode("orbit", s);
    expect(readOverviewMode(s)).toBe("orbit");
    expect(s.data.get(LEGACY_VIEW_KEY)).toBe("shell");
  });
  it("survives storage that throws or is missing", () => {
    const broken = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); } };
    expect(readOverviewMode(broken)).toBe("orbit");
    expect(() => writeOverviewMode("processes", broken)).not.toThrow();
    expect(readOverviewMode(undefined)).toBe("orbit");
    expect(readOverviewPanels(broken)).toEqual([]);
  });
  it("remembers which panels are open under Orbit and ignores anything else", () => {
    expect(readOverviewPanels(store())).toEqual([]);
    expect(readOverviewPanels(store({ [PANELS_KEY]: "details,missions" }))).toEqual(["details", "missions"]);
    expect(readOverviewPanels(store({ [PANELS_KEY]: "constructor,,details" }))).toEqual(["details"]);
  });
});
