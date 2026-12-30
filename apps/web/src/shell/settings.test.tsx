import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { RemoteSessionContext } from "../auth/remote-session.js";
import type { Workspace } from "../api.js";
import { Settings } from "./Settings.js";

const workspace: Workspace = {
  workspace: "personal", assistants: ["fake-a", "fake-b"], repoAllowlist: ["/repos/one", "/repos/two"],
  failover: { auto: false, softThresholdPct: 80, triggers: [] },
};

describe("Settings", () => {
  it("shows the workspace it reads and links the off-rail pages that have something to show", () => {
    const html = renderToStaticMarkup(<Settings workspace={workspace} error={null} />);
    expect(html).toContain("<h1>Settings</h1>");
    expect(html).toContain("personal");
    expect(html).toContain("<b>one</b> <code>/repos/one</code>");
    // The agents themselves come with a read; until then the workspace's own count stands.
    expect(html).toContain("2 configured");
    expect(html).toContain('href="#/agents"');
    expect(html).toContain('href="#/missions/board/scheduled"');
    expect(html).toContain('href="#/about"');
    for (const href of ["#/memory", "#/usage", "#/health"]) expect(html).toContain(`href="${href}"`);
    // Pages that only describe a plan are not offered.
    for (const href of ["#/routing", "#/traces", "#/tools"]) expect(html).not.toContain(`href="${href}"`);
    expect(html).not.toContain("Planned integration");
    // Local mode has no remote session, so there is nothing to sign out of.
    expect(html).not.toContain("Sign out");
  });
  it("lists Traces only while delivery records exist, and says when the workspace is unreadable", () => {
    const off = renderToStaticMarkup(<Settings workspace={workspace} error={null} />);
    const on = renderToStaticMarkup(<Settings workspace={{ ...workspace, sessionInput: { enabled: true } }} error={null} />);
    expect(off).not.toContain('href="#/traces"');
    expect(on).toContain('href="#/traces"');
    expect(renderToStaticMarkup(<Settings workspace={null} error="boom" />)).toContain("Unavailable");
  });
  it("offers every colour theme and the device's own", () => {
    const html = renderToStaticMarkup(<Settings workspace={workspace} error={null} />);
    expect(html.match(/type="radio"/g)).toHaveLength(5);
    for (const label of ["Abyss", "Ember", "Dawn", "Mist", "Match device"]) expect(html).toContain(label);
  });
  it("leaves Sign out to the account menu, also in remote mode", () => {
    const html = renderToStaticMarkup(<RemoteSessionContext.Provider value={{ signOut: () => {} }}>
      <Settings workspace={workspace} error={null} />
    </RemoteSessionContext.Provider>);
    expect(html).not.toContain("Sign out");
  });
});
