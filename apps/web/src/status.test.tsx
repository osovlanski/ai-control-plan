import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { Assistant, TaskSummary } from "./api.js";
import type { Mission } from "./board/execution.js";
import { MissionHistory } from "./shell/MissionHistory.js";
import { liveItems, SPOTLIGHT_SHORTCUTS } from "./shell/Spotlight.js";
import { MissionStatus, statusKind } from "./ui.js";
import { describeState } from "./orbital.js";

const task = (id: string, state: string, over: Partial<Mission> = {}): Mission => ({
  id, goal: `Goal ${id}`, state, phase: null, profile: "auto", repoPath: null,
  createdAt: "2026-12-15T10:00:00.000Z", updatedAt: "2026-12-15T10:00:00.000Z", ...over,
} as TaskSummary as Mission);

describe("mission status dot", () => {
  it("maps every effective state to one of four fixed colours", () => {
    const kind = (state: string) => statusKind(describeState(state).tone);
    expect(["RUNNING", "ROUTING", "HANDING_OFF"].map(kind)).toEqual(["running", "running", "running"]);
    expect(["AWAITING_APPROVAL", "WAITING_INPUT", "WAITING_RESOURCE", "LIMIT_PAUSED"].map(kind)).toEqual(["waiting", "waiting", "waiting", "waiting"]);
    expect(kind("FAILED")).toBe("failed");
    expect(["COMPLETED", "CANCELLED", "CREATED", "RUNTIME_UNKNOWN", "SOMETHING_NEW"].map(kind)).toEqual(["idle", "idle", "idle", "idle", "idle"]);
  });
  it("keeps the plane's label as text and hides the dot from assistive tech", () => {
    const html = renderToStaticMarkup(<MissionStatus state="AWAITING_APPROVAL" />);
    expect(html).toContain("status-waiting");
    expect(html).toContain('<span class="status-dot" aria-hidden="true"></span>');
    expect(html).toContain("Approval required");
  });
  it("an override label (failed read) is grey, not a guessed state", () => {
    expect(renderToStaticMarkup(<MissionStatus state="RUNNING" label="State unavailable" />)).toContain("status-idle");
  });
});

describe("Missions history", () => {
  it("groups needs you, running and settled missions, in that order, and says a status only where it adds something", () => {
    const html = renderToStaticMarkup(<MissionHistory loading={false} error={null} tasks={[
      task("AG-done", "COMPLETED"), task("AG-stop", "FAILED"), task("AG-run", "RUNNING", { execution: { awaitingApproval: false, assistants: ["a"], verified: true } }),
      task("AG-ask", "RUNNING", { execution: { awaitingApproval: true, assistants: [], verified: true } }),
    ]} />);
    const at = (s: string) => html.indexOf(s);
    expect(at("Needs you")).toBeLessThan(at("Goal AG-ask"));
    expect(at("Goal AG-ask")).toBeLessThan(at(">Running"));
    expect(at(">Running")).toBeLessThan(at("Goal AG-run"));
    expect(at("Goal AG-run")).toBeLessThan(at(">Earlier"));
    expect(at(">Earlier")).toBeLessThan(at("Goal AG-done"));
    expect(html).toContain("Approval required");
    expect(html).toContain("Failed");
    expect(html).not.toContain("Completed");
    expect(html).not.toContain("· AG-done");
  });
  it("a failed read keeps the last rows ungrouped with an explicit unknown state", () => {
    const html = renderToStaticMarkup(<MissionHistory loading={false} error="boom" tasks={[task("AG-1", "RUNNING")]} />);
    expect(html).not.toContain("Needs you");
    expect(html).toContain("State unavailable");
    expect(html).toContain("status-idle");
  });
});

describe("Spotlight live items", () => {
  const agent = { id: "claude-a", provider: "claude", enabled: true, manifestUpdatedAt: null, manifest: null } as Assistant;
  it("always offers New mission, and lists missions needs-you first and agents with their standing", () => {
    const items = liveItems([task("AG-1", "COMPLETED"), task("AG-2", "WAITING_INPUT")], [agent], undefined);
    expect(items.map(i => i.id)).toEqual(["action:new-mission", "mission:AG-2", "mission:AG-1", "agent:claude-a"]);
    expect(items[0]).toMatchObject({ href: "#/shell", shortcut: SPOTLIGHT_SHORTCUTS.newMission });
    expect(items[3]).toMatchObject({ group: "Agents", href: "#/agents", detail: "Enabled" });
  });
  it("Approve pending opens the waiting mission instead of approving from the palette", () => {
    const ask = task("AG-9", "RUNNING", { execution: { awaitingApproval: true, assistants: [], verified: true } });
    const approval = liveItems([task("AG-1", "RUNNING"), ask], [], undefined).find(i => i.id === "action:approval");
    expect(approval).toMatchObject({ label: "Approve pending", href: "#/shell/AG-9" });
    expect(approval?.run).toBeUndefined();
  });
  it("Cancel current is offered only for the open, unfinished mission, and needs confirming", () => {
    expect(liveItems([task("AG-1", "RUNNING")], [], undefined).some(i => i.id === "action:cancel")).toBe(false);
    expect(liveItems([task("AG-1", "COMPLETED")], [], "AG-1").some(i => i.id === "action:cancel")).toBe(false);
    const cancel = liveItems([task("AG-1", "RUNNING")], [], "AG-1").find(i => i.id === "action:cancel");
    expect(cancel?.run?.confirm).toMatch(/Enter again/);
  });
});
