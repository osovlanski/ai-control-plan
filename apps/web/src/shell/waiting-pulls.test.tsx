import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { WaitingPull, WaitingPulls } from "../api.js";
import type { Mission } from "../board/execution.js";
import { MissionsHome, homeHeadline } from "./MissionsHome.js";
import { nextMorning, pullsView, readLater, returnsAt, type PullsRead } from "./waiting-pulls.js";

const NOW = Date.parse("2026-12-30T12:00:00Z");
const pull = (number: number, over: Partial<WaitingPull> = {}): WaitingPull => ({
  repo: "osovlanski/ai-control-plan", number, title: `Change ${number}`, url: `https://github.com/osovlanski/ai-control-plan/pull/${number}`, head: "a".repeat(40), createdAt: "2026-12-30T10:00:00Z",
  reasons: [{ name: "database", detail: "migrations/080.sql" }], card: { changed: "א.", feel: "ב.", risk: "ג." }, summary: "", hasPicture: true, ...over,
});
const read = (waiting: WaitingPull[], readAt: string | null = new Date().toISOString(), failing = false): WaitingPulls =>
  ({ configured: true, repos: [{ repo: "osovlanski/ai-control-plan", readAt, failing }, { repo: "osovlanski/cockpit", readAt: new Date().toISOString(), failing: false }], waiting });
const mission = (id: string, state: string, stage: string): Mission => ({
  id, goal: `Goal ${id}`, state, phase: null, profile: "default", repoPath: null, createdAt: "", updatedAt: "", stage: { value: stage, rule: "test" },
});
const home = (pulls: PullsRead, tasks = [mission("a", "RUNNING", "working")], error: string | null = null) =>
  renderToStaticMarkup(<MissionsHome tasks={tasks} loading={false} error={error} active workspace="test" onChanged={() => {}} pulls={pulls} />);

describe("waiting pull requests on Home", () => {
  it("are counted with the missions, which come first", () => {
    const both = home(read([pull(7), pull(8)]), [mission("m", "AWAITING_APPROVAL", "needs-you")]);
    expect(both).toContain("Three things need you.");
    expect(both).toContain('aria-label="Needs you"');
    expect(both).not.toContain("Open on GitHub");
    expect(both).toMatch(/Then:.*Change 7/);
  });

  it("show the picture, the rule's reasons and the way to GitHub, and no way to merge", () => {
    const html = home(read([pull(7, { reasons: ["database", "card", "sign-in", "tests", "server"].map(name => ({ name, detail: `${name}.ts` })) })]));
    expect(html).toContain("One thing needs you.");
    expect(html).toContain(`/api/pull-requests/ai-control-plan/7/${"a".repeat(40)}/picture.png`);
    expect(html).toContain("<b>Database</b> <span>database.ts</span>");
    expect(html).toContain("and 2 more");
    expect(html).not.toContain("tests.ts");
    expect(html).toMatch(/href="https:\/\/github\.com\/osovlanski\/ai-control-plan\/pull\/7" target="_blank" rel="noopener noreferrer"/);
    expect(html).not.toMatch(/merge/i);
  });

  it("without a picture show the first lines, and what GitHub says stays text", () => {
    const html = home(read([pull(9, { repo: "osovlanski/cockpit", title: "<img src=x>", summary: "<b>First</b> lines.", card: null, reasons: [], hasPicture: false })]));
    expect(html).toContain("&lt;b&gt;First&lt;/b&gt; lines.");
    expect(html).toContain("&lt;img src=x&gt;");
    expect(html).not.toContain("picture.png");
    expect(html).not.toContain("because of");
  });

  it("never let Home call all of it clear when they were not read", () => {
    expect(home("off")).toContain("All clear.");
    expect(home({ configured: false, repos: [], waiting: [] })).toContain("All clear.");
    expect(home(read([]))).toContain("All clear.");
    expect(home("reading")).toContain("Reading missions…");
    for (const pulls of ["unread", read([], null, true), read([], null), read([], new Date(Date.now() - 45 * 60_000).toISOString(), true)] as const) {
      expect(home(pulls)).not.toContain("All clear.");
      expect(home(pulls)).toContain("No mission needs you.");
    }
    expect(homeHeadline({ loading: false, error: null, total: 0, needs: 0, results: 0, unread: true })).toBe("What are we working on?");
    expect(home(read([pull(7)]), undefined, "boom")).not.toContain("Open on GitHub");
  });

  it("say how old the last read is after 30 minutes, and nothing before", () => {
    const at = (minutes: number) => pullsView(read([pull(7)], new Date(NOW - minutes * 60_000).toISOString(), true), {}, NOW).note;
    expect(at(30)).toBe("");
    expect(at(31)).toBe("Pull requests were last read 31 minutes ago.");
    expect(at(60)).toBe("Pull requests were last read 1 hour ago.");
    expect(at(185)).toBe("Pull requests were last read 3 hours ago.");
    expect(pullsView(read([], null, true), {}, NOW).note).toBe("Pull requests can't be read right now.");
    expect(pullsView(read([], null), {}, NOW).note).toBe("Pull requests are still being read.");
  });

  it("put off leave until their time and then return", () => {
    const later = { "osovlanski/ai-control-plan#7": "2026-12-31T06:00:00.000Z" };
    const shown = (now: number) => pullsView(read([pull(7), pull(8)]), later, now).waiting.map(p => p.number);
    expect(shown(NOW)).toEqual([8]);
    expect(shown(Date.parse(later["osovlanski/ai-control-plan#7"]))).toEqual([7, 8]);
  });

  it("read a broken saved Later as none", () => {
    for (const bad of [null, "{", "[]", "3", '{"a":4,"b":"never"}']) expect(readLater("w", { getItem: () => bad })).toEqual({});
  });

  it("return at 08:00 in Israel, in winter and in summer, on the day the clock changes and before dawn", () => {
    for (const [now, want] of [
      ["2026-12-30T12:00:00Z", "2026-12-31T06:00:00.000Z"], ["2026-12-30T23:30:00Z", "2026-12-31T06:00:00.000Z"], ["2026-12-30T06:00:00Z", "2026-12-31T06:00:00.000Z"],
      ["2026-07-01T12:00:00Z", "2026-07-02T05:00:00.000Z"], ["2026-03-26T12:00:00Z", "2026-03-27T05:00:00.000Z"], ["2026-10-24T12:00:00Z", "2026-10-25T06:00:00.000Z"],
    ] as const) expect(nextMorning(new Date(now)).toISOString()).toBe(want);
    expect(returnsAt("2026-12-31T06:00:00.000Z")).toBe("Thu 08:00");
  });
});
