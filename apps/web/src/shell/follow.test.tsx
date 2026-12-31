import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { MissionFollow, MissionFollowReason } from "../api.js";
import { canOffer, followRead } from "./follow.js";
import { Track } from "./FollowTrack.js";

const pullRequest = { repo: "osovlanski/demo", number: 731, url: "javascript:alert(1)" };
const follow = (over: Partial<MissionFollow>): MissionFollow => ({ state: "checks", startedAt: "", updatedAt: "", pullRequest, ...over });
const none = (reason: MissionFollowReason) => { const { pullRequest: _pr, ...rest } = follow({ state: "your-turn", reason }); return rest; };

describe("the track of a followed mission", () => {
  it("shows where it stands, and only a merge fills the last point", () => {
    expect(followRead(follow({})).points).toEqual(["past", "now", "next", "next", "next"]);
    expect(followRead(follow({ state: "merged" })).points.at(-1)).toBe("past");
    for (const state of ["waiting", "opening", "checks", "fixing", "your-turn", "closed", "stopped"] as const) expect(followRead(follow({ state })).points.at(-1)).toBe("next");
  });
  it("does not claim checks that nobody saw pass", () => {
    for (const reason of ["no_github_checks", "branch_moved", "github_refused", "checks_failed"] as const) expect(followRead(follow({ state: "your-turn", reason })).points[1]).not.toBe("past");
    expect(followRead(follow({ state: "your-turn", reason: "ready" })).points[1]).toBe("past");
  });
  it("says which try runs, and why no other starts", () => {
    const failed = [{ name: "web tests", url: "https://github.com/osovlanski/demo/actions/runs/1" }];
    expect(followRead(follow({ failed }))).toMatchObject({ line: "The agent starts a fix as soon as it is free. One check failed:", names: true });
    expect(followRead(follow({ state: "fixing", tries: 2, failed }))).toMatchObject({ line: "The agent is fixing it, try 2 of 3:", yours: false });
    expect(followRead(follow({ tries: 1 })).line).toBe("Checks are running again, after try 1 of 3.");
    expect(followRead(follow({ state: "your-turn", reason: "ready", tries: 1 })).points).toEqual(["past", "past", "past", "now", "next"]);
    for (const reason of ["fix_failed", "fix_changed_nothing", "tries_used", "budget_used", "workflow_files", "push_failed", "own_checks_failed", "not_checked"] as const) {
      const read = followRead(follow({ state: "your-turn", reason, tries: 1, failed }));
      expect(read).toMatchObject({ yours: true, again: null, names: true, points: ["past", "bad", "bad", "now", "next"] });
      expect(read.line).not.toMatch(/no pull request|needs you/i);
      expect(read.line).toMatch(/ One check failed:$/);
    }
  });
  it("leads to a fix that waits for an answer, unless it is the mission on the page", () => {
    const waiting = follow({ state: "fixing", tries: 1, fix: { taskId: "AG-fix", waits: true } });
    expect(renderToStaticMarkup(<Track follow={waiting} taskId="AG-first" />)).toContain('href="#/shell/AG-fix"');
    expect(renderToStaticMarkup(<Track follow={waiting} taskId="AG-fix" />)).not.toContain("Open the fix");
    expect(followRead(waiting).line).toBe("The fix waits for your answer, try 1 of 3.");
  });
  it("offers another try only where something may have changed, never after an unknown outcome", () => {
    expect(followRead(none("push_failed")).again).toBe("Try again");
    for (const reason of ["unsure", "no_changes", "workflow_files", "mission_failed"] as const) expect(followRead(none(reason)).again).toBeNull();
    expect(followRead(follow({ state: "closed" }))).toMatchObject({ again: null, stop: false });
    expect(followRead(follow({ state: "stopped" }))).toMatchObject({ again: "Follow again", stop: false });
  });
  it("shows the name of a check as text, and builds the address itself", () => {
    const html = renderToStaticMarkup(<Track onStop={() => {}} follow={follow({ state: "your-turn", reason: "checks_failed", failed: [{ name: "<img src=x>", url: "https://github.com/osovlanski/demo/actions/runs/1" }] })} />);
    expect(html).toContain("&lt;img src=x&gt;");
    expect(html).toContain("One check failed:");
    expect(html).toContain('href="https://github.com/osovlanski/demo/pull/731"');
    expect(html).not.toContain("javascript:");
    expect(html).toContain("Stop following");
  });
  it("has nothing to press for a session that may only look, and never a merge", () => {
    expect(renderToStaticMarkup(<Track follow={follow({})} />)).not.toContain("<button");
    for (const state of ["checks", "your-turn", "stopped"] as const) expect(renderToStaticMarkup(<Track onStop={() => {}} onAgain={() => {}} follow={follow({ state, reason: "ready" })} />)).not.toMatch(/<(button|a)[^>]*>[^<]*merge/i);
  });
  it("is offered on finished work that changed something", () => {
    expect([canOffer("COMPLETED", 1), canOffer("COMPLETED", 0), canOffer("FAILED", 1), canOffer("RUNNING", 1)]).toEqual([true, false, false, false]);
  });
});
