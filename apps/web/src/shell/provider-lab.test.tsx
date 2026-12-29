import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ProviderLabDecision, ProviderLabStatus } from "../api.js";
import { TestTube } from "./Lab.js";
import { LAB_ELSEWHERE, LAB_TRIES, labHeadline, labStudies, providerBrand, studySays, tubeTop } from "./provider-lab.js";
import { avatarLetter, UserMenu } from "./UserMenu.js";
import { RemoteSessionContext } from "../auth/remote-session.js";

const NOW = Date.parse("2026-12-29T06:00:00Z");
const decision = (over: Partial<ProviderLabDecision> = {}): ProviderLabDecision => ({
  model: "gemini-3.5-flash-lite", status: "concluded", attempts: 6, blockers: [], evidenceCount: 0, deferredCount: 6, recommendation: null, ...over,
});
const saved = (decisions: ProviderLabDecision[], hoursAgo = 4): ProviderLabStatus =>
  ({ schemaVersion: "1", state: "available", updatedAt: new Date(NOW - hoursAgo * 3_600_000).toISOString(), decisions });
const scheduled = (...args: Parameters<typeof saved>) => labStudies(saved(...args), NOW).filter((s) => s.state !== "elsewhere");

describe("the Lab in words", () => {
  it("names the brand and keeps the exact model as detail", () => {
    expect(providerBrand("gemini-3.6-flash")).toBe("Gemini");
    expect(providerBrand("amazon/ergo-1.0-20261201")).toBe("Ergo");
    expect(providerBrand("claude-sonnet-5-5")).toBe("Claude");
    expect(providerBrand("gpt-5.6-sol")).toBe("OpenAI");
    expect(providerBrand("fake-1")).toBe("Other model");
  });

  it("says that six tries were put off, and does not call that a failure", () => {
    const status = saved([decision()]);
    expect(labHeadline(status, false, NOW)).toBe("One study ended without an answer.");
    expect(scheduled([decision()])[0]).toMatchObject({ name: "Gemini", sub: "Ended", state: "ended", moving: false,
      says: "All 6 tries were put off, so there is nothing to judge by.", tries: { counted: 0, putOff: 6 } });
  });

  it("tells a study that collects from one that passed and one that did not", () => {
    const open = decision({ status: "eligible", attempts: 3, evidenceCount: 2, deferredCount: 1 });
    expect(scheduled([open])[0]).toMatchObject({ sub: "Try 4 of 6", moving: true, says: "2 tries counted, 1 put off." });
    expect(labHeadline(saved([open]), false, NOW)).toBe("One study is running.");
    expect(studySays(decision({ status: "recommend", attempts: 3, evidenceCount: 3, deferredCount: 0 }))).toBe("It passed, on 3 tries that counted.");
    expect(studySays(decision({ attempts: 1, evidenceCount: 1, deferredCount: 0 }))).toBe("1 try counted. It did not pass.");
    expect(studySays(decision({ status: "eligible", attempts: 0, deferredCount: 0 }))).toBe("No try yet.");
    expect(studySays(decision({ status: "eligible", attempts: 1, deferredCount: 1 }))).toBe("The only try was put off, so there is nothing to judge by yet.");
    expect(labHeadline(saved([open, decision({ model: "gemini-3.6-flash", status: "recommend", evidenceCount: 3, deferredCount: 0 })]), false, NOW)).toBe("One study passed.");
  });

  it("does not say that a study runs when its schedule went quiet", () => {
    const open = decision({ status: "eligible", attempts: 2, evidenceCount: 2, deferredCount: 0 });
    expect(scheduled([open], 72)[0]).toMatchObject({ sub: "Not moving", moving: false });
    expect(labHeadline(saved([open], 72), false, NOW)).toBe("One study stopped before the end.");
  });

  it("never reads a failed or missing read as quiet", () => {
    expect(labHeadline(null, false, NOW)).toBe("Reading the Lab…");
    expect(labHeadline(null, true, NOW)).toBe("The Lab can’t be read.");
    expect(labHeadline({ schemaVersion: "1", state: "not-configured", updatedAt: null, decisions: [] }, false, NOW)).toBe("No study is scheduled.");
  });

  it("puts every model in the Plane's order, then the four studies kept elsewhere, each with a link to its results", () => {
    const all = labStudies(saved([decision({ model: "gemini-3.6-flash" }), decision({ model: "fake-1" }), decision()]), NOW);
    expect(all.map((s) => s.name)).toEqual(["Gemini 3.6 Flash", "Other model", "Gemini 3.5 Flash Lite", "Gemini", "Ergo", "Ollama", "Jev"]);
    expect(new Set(all.map((s) => s.id)).size).toBe(all.length);
    expect(labStudies(null)).toEqual(LAB_ELSEWHERE);
    for (const s of LAB_ELSEWHERE) expect(s.at?.href).toMatch(/^https:\/\/github\.com\/osovlanski\/ai-control-plan\/blob\/main\/docs\//);
  });

  it("counts to the same number of tries as the schedule on the server", () => {
    const source = readFileSync(new URL("../../../api/src/provider-lab/autopilot.ts", import.meta.url), "utf8");
    expect(source).toContain(`const maxWindowsPerModel = ${LAB_TRIES};`);
  });
});

describe("a test tube", () => {
  const draw = (over: Partial<ProviderLabDecision>, hoursAgo?: number) => renderToStaticMarkup(<TestTube study={scheduled([decision(over)], hoursAgo)[0]!} />);
  it("fills up to the tries that counted, with a mark for each try", () => {
    const html = draw({ status: "eligible", attempts: 3, evidenceCount: 3, deferredCount: 0 });
    expect(html).toContain(`inset(${tubeTop(.5).toFixed(2)}% 0 0 0)`);
    expect(html.match(/lab-mark/g)).toHaveLength(6);
    expect(html.match(/lab-bubble/g)).toHaveLength(3);
    expect(html).not.toContain("cork");
    expect(draw({ status: "eligible", attempts: 3, evidenceCount: 3, deferredCount: 0 }, 72)).not.toContain("lab-bubble");
  });
  it("keeps only a trace under the first mark when every try was put off, and a cork when it is over", () => {
    const html = draw({});
    const top = Number(/inset\(([\d.]+)%/.exec(html)![1]);
    expect(top).toBeGreaterThan(tubeTop(1 / 6));
    expect(html).toContain("cork");
  });
  it("shows no level for a study kept elsewhere", () => {
    const html = renderToStaticMarkup(<TestTube study={LAB_ELSEWHERE[0]!} />);
    expect(html).not.toMatch(/lab-top|lab-mark/);
    expect(html).toContain('data-state="elsewhere"');
  });
});

describe("Account menu", () => {
  it("takes the avatar letter from the workspace", () => {
    expect(avatarLetter("personal")).toBe("P");
    expect(avatarLetter("  ")).toBe("·");
    expect(avatarLetter(null)).toBe("·");
  });
  it("renders a closed menu button with the workspace name; the public app gets a plain label", () => {
    const html = renderToStaticMarkup(<UserMenu workspace="personal" />);
    expect(html).toContain('aria-haspopup="menu"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain("<strong>personal</strong>");
    // The name is all it says: how this browser reached the plane is no news to the person who opened it.
    expect(html).toContain('aria-label="Account: personal"');
    expect(html).not.toContain("Sign out");
    const remote = renderToStaticMarkup(<RemoteSessionContext.Provider value={{ signOut: () => {} }}><UserMenu workspace="personal" /></RemoteSessionContext.Provider>);
    expect(remote).not.toContain("Sign out"); // only inside the open menu
    const pub = renderToStaticMarkup(<UserMenu workspace={null} publicMode />);
    expect(pub).not.toContain("<button");
    expect(pub).toContain("Public read-only access");
    expect(renderToStaticMarkup(<UserMenu workspace={null} publicMode compact />)).toBe("");
  });
});
