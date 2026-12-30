import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { InstalledApp } from "../api.js";
import { appLine, approvalFacts, appsHeadline, appWord, otherEffects, runtimeNames } from "./app-reach.js";
import { Apps } from "./Apps.js";

const app = (over: Partial<InstalledApp> = {}): InstalledApp =>
  ({ id: "diy", name: "DIY", version: "1.0.0", enabled: true, pinned: true, runtimes: ["claude-code"], toolCount: 6, effects: ["read", "write_local"], packageDigest: "sha256:0", ...over });

describe("what an app can reach", () => {
  it("names the furthest thing it can do, in whatever order the plane lists the effects", () => {
    expect(appWord(app())).toBe("Stays here");
    expect(appWord(app({ effects: ["external_write", "read"] }))).toBe("Reaches outside");
    expect(appWord(app({ effects: ["send", "external_write", "read"] }))).toBe("Can send");
    expect(appWord(app({ effects: ["send", "spend", "read"] }))).toBe("Can spend");
    expect(appWord(app({ effects: ["spend"], enabled: false }))).toBe("Off");
  });
  it("never calls an effect it does not know local", () => {
    const odd = app({ effects: ["read", "teleport"] });
    expect(appWord(odd)).toBe("Reach unknown");
    expect(otherEffects(odd)).toEqual(["teleport"]);
    expect(appWord(app({ effects: ["spend", "teleport"] }))).toBe("Can spend");
  });
  it("says missions can use it only when it is on, pinned and has an agent to run it", () => {
    expect(appLine(app())).toBe("On. Missions can use it.");
    expect(appLine(app({ pinned: false }))).toContain("not approved");
    expect(appLine(app({ runtimes: [] }))).toContain("no agent here can run it");
    expect(appLine(app({ enabled: false, pinned: false }))).toBe("Off. No mission can use it.");
  });
  it("names the agents that can run it, and keeps an id it does not know", () => {
    expect(runtimeNames(app({ runtimes: ["claude-code", "codex"] }))).toBe("Claude Code and Codex");
    expect(runtimeNames(app({ runtimes: ["other"] }))).toBe("other");
  });
});

describe("what an approval lets in", () => {
  it("says whether steps still ask, what it needs and what it adds", () => {
    expect(approvalFacts(app())).toEqual(["Missions can use its tools. Your approval settings still decide which steps ask first.", "Only this version. The next one asks again."]);
    const facts = approvalFacts({ effects: ["read", "send"], secrets: [{ type: "env", name: "MAIL_KEY" }], schedules: 2 });
    expect(facts[0]).toContain("asks you");
    expect(facts[1]).toBe("It needs MAIL_KEY, set on the server.");
    expect(facts[2]).toBe("It adds 2 schedules, paused until you turn them on.");
    expect(approvalFacts({ effects: ["teleport"] })[0]).toContain("reach outside");
  });
});

describe("the Apps headline", () => {
  it("counts what is on, and a failed read is not an empty shelf", () => {
    expect(appsHeadline(undefined, false)).toBe("Reading apps…");
    expect(appsHeadline(undefined, true)).toBe("Apps can’t be read.");
    expect(appsHeadline([], false)).toBe("No apps yet.");
    expect(appsHeadline([app(), app({ enabled: false })], false)).toBe("One app is on.");
    expect(appsHeadline([app(), app()], false)).toBe("Two apps are on.");
    expect(appsHeadline([app({ enabled: false })], false)).toBe("The app is off.");
    expect(appsHeadline([app({ enabled: false }), app({ enabled: false })], false)).toBe("All apps are off.");
    expect(appsHeadline(Array.from({ length: 12 }, () => app()), false)).toBe("12 apps are on.");
  });
  it("opens while the registry is still being read", () => {
    const html = renderToStaticMarkup(<Apps />);
    expect(html).toContain('aria-label="Installed apps"');
    expect(html).toContain("Reading apps…");
    expect(html).not.toContain("Apps are installed in Cockpit");
  });
});
