import { describe, expect, it } from "vitest";
import { APPLICATIONS, MISSION_IDEAS_PATH, MISSION_SCHEDULED_PATH, NAVIGATION, navigationScreen, readRoute, screenLabel } from "./routes.js";

describe("application routes", () => {
  it("opens Missions by default and round-trips all thirteen applications", () => {
    for (const hash of ["", "#", "#/", "#/missions", "#/missions/"]) expect(readRoute(hash)).toMatchObject({ screen: "shell", key: "shell" });
    expect(readRoute("#/shell")).not.toHaveProperty("taskId");
    expect(APPLICATIONS).toHaveLength(13);
    for (const { screen } of APPLICATIONS) expect(readRoute(`#/${screen}`).screen).toBe(screen);
  });
  it("addresses Shell history and an existing mission without path traversal", () => {
    expect(readRoute("#/shell")).toMatchObject({ screen: "shell" });
    expect(readRoute("#/shell/AG-123")).toMatchObject({ screen: "shell", taskId: "AG-123" });
    for (const path of ["%", "a%2Fb", "..", "a/b"]) expect(readRoute(`#/shell/${path}`).screen).toBe("unavailable");
  });
  it("keeps a durable mission destination and rejects malformed/path IDs", () => {
    expect(readRoute("#/missions/AG-123")).toMatchObject({ screen: "mission", taskId: "AG-123" });
    for (const hash of ["#/unknown", "#/missions/%", "#/missions/a%2Fb", "#/missions/.."]) {
      expect(readRoute(hash).screen).toBe("unavailable");
    }
  });
  it("opens a mission on its pending approval, with no approval ID in the URL", () => {
    expect(readRoute("#/missions/AG-123/approval")).toMatchObject({ screen: "mission", taskId: "AG-123", focus: "approval", key: "missions/AG-123/approval" });
    expect(readRoute("#/missions/AG-123/approval/")).toMatchObject({ screen: "mission", taskId: "AG-123", focus: "approval" });
    expect(readRoute("#/missions/AG-123")).not.toHaveProperty("focus");
    expect(navigationScreen(readRoute("#/missions/AG-123/approval"))).toBe("shell");
    // Only the mission page has an approval card; any other suffix or a Shell conversation is not a page.
    for (const hash of ["#/shell/AG-123/approval", "#/missions/AG-123/answer", "#/missions/AG-123/approval/x", "#/missions/a%2Fb/approval"]) {
      expect(readRoute(hash).screen).toBe("unavailable");
    }
  });
  it("puts Ideas under Missions without reserving an existing mission ID", () => {
    const ideas = readRoute(`#/${MISSION_IDEAS_PATH}`);
    expect(ideas.screen).toBe("ideas");
    expect(navigationScreen(ideas)).toBe("shell");
    expect(readRoute("#/missions/ideas")).toMatchObject({ screen: "mission", taskId: "ideas" });
  });
  it("puts Scheduled under Missions without reserving an existing mission ID", () => {
    const scheduled = readRoute(`#/${MISSION_SCHEDULED_PATH}`);
    expect(scheduled).toEqual({ screen: "scheduled", key: MISSION_SCHEDULED_PATH });
    expect(navigationScreen(scheduled)).toBe("shell");
    expect(screenLabel(scheduled)).toBe("Missions");
    expect(readRoute("#/missions/scheduled")).toMatchObject({ screen: "mission", taskId: "scheduled" });
  });
  it("puts five destinations on the rail and every other application behind Settings or Apps, each exactly once", () => {
    const screens = [...NAVIGATION.primary, ...NAVIGATION.system, ...NAVIGATION.hidden].map(n => n.screen);
    expect(screens).toEqual(["shell", "apps", "overview", "agents", "settings", "memory", "routing", "traces", "tools", "discover", "instructions", "usage", "health", "about"]);
    expect(NAVIGATION.primary.map(n => n.screen)).toEqual(["shell", "apps", "overview"]);
    expect(NAVIGATION.system.map(n => n.screen)).toEqual(["agents", "settings"]);
    expect(NAVIGATION.hidden.map(n => n.screen)).toEqual(["memory", "routing", "traces", "tools", "discover", "instructions", "usage", "health", "about"]);
    for (const { screen } of APPLICATIONS) expect(screens).toContain(screen);
    expect(navigationScreen(readRoute("#/shell/AG-123"))).toBe("shell");
    expect(navigationScreen(readRoute("#/missions/AG-123"))).toBe("shell");
    expect(navigationScreen(readRoute("#/missions"))).toBe("shell");
    for (const hidden of ["#/memory", "#/routing", "#/traces", "#/about"]) expect(navigationScreen(readRoute(hidden))).toBe("settings");
    expect(navigationScreen(readRoute("#/tools"))).toBe("apps");
    expect(navigationScreen(readRoute("#/discover"))).toBe("apps");
    expect(navigationScreen(readRoute("#/instructions"))).toBe("apps");
    expect(navigationScreen(readRoute("#/health"))).toBe("settings");
    expect(navigationScreen(readRoute("#/usage"))).toBe("settings");
    expect(navigationScreen(readRoute("#/nope"))).toBeUndefined();
  });
  it("names each page by itself, not by the rail item that is marked", () => {
    expect(screenLabel(readRoute(""))).toBe("Missions");
    expect(screenLabel(readRoute("#/missions/AG-1"))).toBe("Missions");
    expect(screenLabel(readRoute("#/overview"))).toBe("Overview");
    expect(screenLabel(readRoute("#/tools"))).toBe("Tools");
    expect(screenLabel(readRoute("#/about"))).toBe("About");
    expect(screenLabel(readRoute("#/nope"))).toBe("Page unavailable");
  });
});
