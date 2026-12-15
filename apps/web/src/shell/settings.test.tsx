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
  it("shows the workspace it reads and links every page that is off the rail", () => {
    const html = renderToStaticMarkup(<Settings workspace={workspace} error={null} />);
    expect(html).toContain("<h1>Settings</h1>");
    expect(html).toContain("personal");
    expect(html).toContain("<code>/repos/one</code>");
    expect(html).toContain("2 configured");
    for (const href of ["#/memory", "#/routing", "#/traces", "#/tools", "#/about"]) expect(html).toContain(`href="${href}"`);
    expect(html).not.toContain("Planned integration");
    // Local mode has no remote session, so there is nothing to sign out of.
    expect(html).not.toContain("Sign out");
  });
  it("marks Traces ready only while delivery records exist, and says when the workspace is unreadable", () => {
    const off = renderToStaticMarkup(<Settings workspace={workspace} error={null} />);
    const on = renderToStaticMarkup(<Settings workspace={{ ...workspace, sessionInput: { enabled: true } }} error={null} />);
    expect(off.match(/Coming later/g)).toHaveLength(4);
    expect(on.match(/Coming later/g)).toHaveLength(3);
    expect(renderToStaticMarkup(<Settings workspace={null} error="boom" />)).toContain("Unavailable");
  });
  it("offers Sign out in remote mode", () => {
    const html = renderToStaticMarkup(<RemoteSessionContext.Provider value={{ signOut: () => {} }}>
      <Settings workspace={workspace} error={null} />
    </RemoteSessionContext.Provider>);
    expect(html).toContain(">Sign out</button>");
  });
});
