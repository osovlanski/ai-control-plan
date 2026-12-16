import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ProviderLabDecision } from "../api.js";
import { decisionsByBrand, providerBrand, UNREAD_LAB_PROVIDERS } from "./provider-lab.js";
import { accessLabel, avatarLetter, UserMenu } from "./UserMenu.js";
import { RemoteSessionContext } from "../auth/remote-session.js";

const decision = (model: string): ProviderLabDecision => ({
  model, status: "concluded", attempts: 1, blockers: [], evidenceCount: 0, deferredCount: 1, recommendation: null,
});

describe("Provider Lab brands", () => {
  it("names the brand and keeps the exact model as detail", () => {
    expect(providerBrand("gemini-3.6-flash")).toBe("Gemini");
    expect(providerBrand("amazon/ergo-1.0-20261201")).toBe("Ergo");
    expect(providerBrand("claude-sonnet-5-5")).toBe("Claude");
    expect(providerBrand("gpt-5.6-sol")).toBe("OpenAI");
    expect(providerBrand("fake-1")).toBe("Other models");
  });
  it("groups by brand in the Plane's order without dropping or merging models", () => {
    const groups = decisionsByBrand([decision("gemini-3.6-flash"), decision("fake-1"), decision("gemini-3.5-flash-lite")]);
    expect(groups.map(g => g.brand)).toEqual(["Gemini", "Other models"]);
    expect(groups[0]!.decisions.map(d => d.model)).toEqual(["gemini-3.6-flash", "gemini-3.5-flash-lite"]);
    expect(decisionsByBrand([])).toEqual([]);
  });
  it("lists every tested provider that has no read route, each with where its evidence lives", () => {
    expect(UNREAD_LAB_PROVIDERS.map(p => p.brand)).toEqual(["Gemini (manual runs)", "Ergo (Amazon)", "Ollama (local)", "Jev (TypeSafe)"]);
    for (const p of UNREAD_LAB_PROVIDERS) expect(p.href).toMatch(/^https:\/\/github\.com\/osovlanski\/ai-control-plan\/blob\/main\/docs\//);
  });
});

describe("Account menu", () => {
  it("labels the access mode and the avatar letter", () => {
    expect(accessLabel(false, false)).toBe("Local workspace");
    expect(accessLabel(false, true)).toBe("Private link");
    expect(accessLabel(true, true)).toBe("Public read-only access");
    expect(avatarLetter("personal")).toBe("P");
    expect(avatarLetter("  ")).toBe("·");
    expect(avatarLetter(null)).toBe("·");
  });
  it("renders a closed menu button with the workspace name; the public app gets a plain label", () => {
    const html = renderToStaticMarkup(<UserMenu workspace="personal" />);
    expect(html).toContain('aria-haspopup="menu"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain("<strong>personal</strong>");
    expect(html).toContain("Local workspace");
    expect(html).not.toContain("Sign out");
    const remote = renderToStaticMarkup(<RemoteSessionContext.Provider value={{ signOut: () => {} }}><UserMenu workspace="personal" /></RemoteSessionContext.Provider>);
    expect(remote).not.toContain("Sign out"); // only inside the open menu
    const pub = renderToStaticMarkup(<UserMenu workspace={null} publicMode />);
    expect(pub).not.toContain("<button");
    expect(pub).toContain("Public read-only access");
    expect(renderToStaticMarkup(<UserMenu workspace={null} publicMode compact />)).toBe("");
  });
});
