import { describe, expect, it } from "vitest";
import { APPLICATIONS, MISSION_IDEAS_PATH, NAVIGATION, navigationScreen, readRoute } from "./routes.js";

describe("application routes", () => {
  it("defaults to Overview and round-trips all eight applications", () => {
    expect(readRoute("").screen).toBe("overview");
    expect(APPLICATIONS).toHaveLength(8);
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
  it("puts Ideas under Missions without reserving an existing mission ID", () => {
    const ideas = readRoute(`#/${MISSION_IDEAS_PATH}`);
    expect(ideas.screen).toBe("ideas");
    expect(navigationScreen(ideas)).toBe("shell");
    expect(readRoute("#/missions/ideas")).toMatchObject({ screen: "mission", taskId: "ideas" });
  });
  it("groups every application exactly once and files missions under Missions", () => {
    const screens = [...NAVIGATION.primary, ...NAVIGATION.system].map(n => n.screen);
    expect(screens).toEqual(["overview", "shell", "agents", "memory", "routing", "traces", "tools", "settings", "about"]);
    expect(NAVIGATION.primary.map(n => n.screen)).toEqual(["overview", "shell"]);
    expect(NAVIGATION.system.map(n => n.screen)).toEqual(["agents", "memory", "routing", "traces", "tools", "settings", "about"]);
    for (const { screen } of APPLICATIONS) expect(screens).toContain(screen);
    expect(navigationScreen(readRoute("#/shell/AG-123"))).toBe("shell");
    expect(navigationScreen(readRoute("#/missions/AG-123"))).toBe("shell");
    expect(navigationScreen(readRoute("#/tools"))).toBe("tools");
    expect(navigationScreen(readRoute("#/nope"))).toBeUndefined();
  });
});
