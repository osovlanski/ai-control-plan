import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { TaskSummary } from "../api.js";
import { fieldPulse } from "../orbital.js";
import { CalmOverview } from "./CalmOverview.js";
import { LEGACY_DIAGNOSTICS_KEY, LEGACY_VIEW_KEY, MODE_KEY, readOverviewMode, writeOverviewMode } from "./overviewMode.js";

const task = (id: string, state: string, goal = `Goal ${id}`): TaskSummary => ({
  id, goal, state, phase: null, profile: "auto", repoPath: null, createdAt: "2026-11-20T10:00:00.000Z", updatedAt: "2026-11-20T10:00:00.000Z",
});
const noop = vi.fn();
const render = (tasks: TaskSummary[], over: Partial<Parameters<typeof CalmOverview>[0]> = {}) =>
  renderToStaticMarkup(<CalmOverview tasks={tasks} current={tasks[0]} snapshot={null} pulse={fieldPulse(tasks)}
    loading={false} error={null} onSelect={noop} onOpen={noop} onNewMission={noop} onShowAll={noop} {...over} />);

describe("calm Overview", () => {
  it("names the one mission that needs a person and says how to act on it", () => {
    const html = render([task("AG-1", "WAITING_INPUT", "Harden the webhook"), task("AG-2", "COMPLETED")]);
    expect(html).toContain("Needs you");
    expect(html).toContain("Harden the webhook");
    expect(html).toContain("Review and decide");
    expect(html).toContain("<b>1</b> need you");
  });
  it("offers a jump to the next mission that needs you without hiding the current one", () => {
    const html = render([task("AG-1", "RUNNING"), task("AG-2", "WAITING_INPUT"), task("AG-3", "LIMIT_PAUSED")]);
    expect(html).toContain("Watch this mission");
    expect(html).toContain("2 more missions need you");
  });
  it("keeps a short mission list and points at the Map for the rest", () => {
    const tasks = Array.from({ length: 7 }, (_, i) => task(`AG-${i}`, "COMPLETED"));
    const html = render(tasks);
    expect(html.match(/aria-pressed/g)).toHaveLength(5);
    expect(html).toContain("Show all 7");
  });
  it("groups the mission list as Needs you, Running, Everything else with the pulse counts", () => {
    // The board passes them already ordered; the groups keep that order and show whole-workspace counts.
    const tasks = [task("AG-1", "AWAITING_APPROVAL"), task("AG-2", "RUNNING"), task("AG-3", "ROUTING"), task("AG-4", "CREATED"), task("AG-5", "COMPLETED")];
    const html = render(tasks);
    const at = (s: string) => html.indexOf(s);
    expect(at(">Needs you <span class=\"calm-group-count\">1</span>")).toBeGreaterThan(-1);
    expect(at(">Running <span class=\"calm-group-count\">2</span>")).toBeGreaterThan(-1);
    expect(at(">Everything else <span class=\"calm-group-count\">2</span>")).toBeGreaterThan(-1);
    expect(at("Goal AG-1</strong>")).toBeLessThan(at(">Running <"));
    expect(at(">Running <")).toBeLessThan(at("Goal AG-2</strong>"));
    expect(at("Goal AG-3</strong>")).toBeLessThan(at(">Everything else <"));
    expect(at(">Everything else <")).toBeLessThan(at("Goal AG-4</strong>"));
  });
  it("leaves out a group with nothing in it", () => {
    const html = render([task("AG-1", "CREATED"), task("AG-2", "COMPLETED")]);
    expect(html).not.toContain("calm-group-needs-you");
    expect(html).not.toContain("calm-group-running");
    expect(html).toContain("calm-group-other");
  });
  it("does not claim counts or an action before the first read", () => {
    const html = render([], { current: undefined, loading: true });
    expect(html).toContain("Reading your workspace…");
    expect(html).not.toContain("Describe a goal");
    expect(html).not.toContain("Mission counts");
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
  it("defaults to Summary", () => expect(readOverviewMode(store())).toBe("summary"));
  it("round-trips each view under one key", () => {
    const s = store();
    for (const mode of ["processes", "map", "summary"] as const) {
      writeOverviewMode(mode, s);
      expect(s.data.get(MODE_KEY)).toBe(mode);
      expect(readOverviewMode(s)).toBe(mode);
    }
  });
  it("maps the two old toggles when no view was saved, and never deletes them", () => {
    expect(readOverviewMode(store({ [LEGACY_VIEW_KEY]: "shell" }))).toBe("processes");
    expect(readOverviewMode(store({ [LEGACY_DIAGNOSTICS_KEY]: "open" }))).toBe("map");
    expect(readOverviewMode(store({ [LEGACY_VIEW_KEY]: "orbit", [LEGACY_DIAGNOSTICS_KEY]: "closed" }))).toBe("summary");
    // The old Shell view won over open diagnostics: it was the one on screen.
    expect(readOverviewMode(store({ [LEGACY_VIEW_KEY]: "shell", [LEGACY_DIAGNOSTICS_KEY]: "open" }))).toBe("processes");
    const s = store({ [LEGACY_VIEW_KEY]: "shell", [LEGACY_DIAGNOSTICS_KEY]: "open" });
    writeOverviewMode("summary", s);
    expect(readOverviewMode(s)).toBe("summary");
    expect(s.data.get(LEGACY_VIEW_KEY)).toBe("shell");
    expect(s.data.get(LEGACY_DIAGNOSTICS_KEY)).toBe("open");
  });
  it("ignores an unknown saved value and survives storage that throws or is missing", () => {
    expect(readOverviewMode(store({ [MODE_KEY]: "orbit", [LEGACY_DIAGNOSTICS_KEY]: "open" }))).toBe("map");
    const broken = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); } };
    expect(readOverviewMode(broken)).toBe("summary");
    expect(() => writeOverviewMode("map", broken)).not.toThrow();
    expect(readOverviewMode(undefined)).toBe("summary");
  });
});
