import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { WaitingPull, WaitingPulls } from "../api.js";
import type { Mission } from "../board/execution.js";
import { MissionsHome, homeHeadline } from "./MissionsHome.js";
import { pullsView, type PullsRead } from "./waiting-pulls.js";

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

  it("and the followed mission that opened one are one thing, with one Later", () => {
    const pullRequest = { repo: "osovlanski/ai-control-plan", number: 7, url: "" };
    const done = (over: Partial<Mission>): Mission => ({ ...mission("m", "COMPLETED", "done"), ...over });
    const ready = done({ follow: { reason: "ready", pullRequest } });
    // The mission says it first; the pull request's own card takes over once the plane has read the list again.
    expect(home(read([]), [ready])).toMatch(/One thing needs you\..*Pull request 7 is ready.*All checks passed.*href="https:\/\/github\.com\/osovlanski\/ai-control-plan\/pull\/7"/);
    const own = home(read([pull(7)]), [ready]);
    expect(own).toContain("One thing needs you.");
    expect(own).toContain('aria-label="Waiting pull request"');
    expect(home(read([pull(7)]), [done({ ...ready, place: { laterUntil: "2027-06-01T06:00:00.000Z" } })])).not.toContain("Change 7");
    const spent = home(read([]), [done({ follow: { reason: "tries_used", tries: 3, pullRequest } })]);
    expect(spent).toContain("Pull request 7 needs you");
    expect(spent).toContain("Three tries did not fix it.");
    expect(spent).not.toMatch(/merge/i);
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
    const until = "2026-12-31T06:00:00.000Z", list = read([pull(7, { laterUntil: until }), pull(8)]);
    const shown = (now: number, pressed = {}) => pullsView(list, pressed, now).waiting.map(p => p.number);
    expect(shown(NOW)).toEqual([8]);
    expect(shown(Date.parse(until))).toEqual([7, 8]);
    // What was just pressed here wins over a list that was read before it.
    expect(shown(NOW, { "osovlanski/ai-control-plan#7": null, "osovlanski/ai-control-plan#8": until })).toEqual([7]);
  });
});
