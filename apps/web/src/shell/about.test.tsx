import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { Assistant, AssistantLifecycle, RuntimeCatalog, Workspace } from "../api.js";
import { About, LayerPanel } from "./About.js";
import { LAYER_NAMES, layerParts, type LayerName, type PlaneReads } from "./about-layers.js";

const lifecycle = (auth: AssistantLifecycle["auth"]["state"], effective = true): AssistantLifecycle => ({
  schemaVersion: "1", catalogued: true, configured: true, installed: { state: "present" }, auth: { state: auth },
  conformance: { required: false, state: "not-run", descriptorVersion: 1 }, enablement: { config: true, operator: effective ? "none" : "disabled", effective },
  readiness: { scope: "request-independent", ready: auth === "ok" && effective, reasons: [] }, requestDependent: [],
});
const agent = (id: string, provider: string, auth: AssistantLifecycle["auth"]["state"], effective = true): Assistant =>
  ({ id, provider, enabled: true, manifestUpdatedAt: null, manifest: null, lifecycle: lifecycle(auth, effective) });
const runtime = (provider: string, label: string, maturity: "verified" | "scaffold" = "verified") =>
  ({ provider, label, transport: "native" as const, maturity, approvalModes: [], conformanceRequired: false });
const catalog: RuntimeCatalog = { schemaVersion: "1", descriptorVersion: 1, runtimes: [
  runtime("anthropic", "Claude Code"), runtime("openai", "Codex"), runtime("openrouter", "Codex via OpenRouter"),
  runtime("cursor", "Cursor CLI", "scaffold"), runtime("fake", "Fake (tests)"),
] };
const workspace: Workspace = { workspace: "personal", assistants: [], repoAllowlist: [], failover: { auto: true, softThresholdPct: 85, triggers: [] },
  scheduler: { enabled: true }, composer: { enabled: false, requireRevision: false }, routing: { appliesEffort: true } };
const none: PlaneReads = { workspace: null, assistants: null, catalog: null, autopilot: null, apps: null };
const read: PlaneReads = { ...none, workspace, catalog, apps: "off",
  assistants: [agent("a", "anthropic", "ok"), agent("b", "openai", "ok", false), agent("c", "openrouter", "missing")],
  autopilot: { status: "stopped" } as PlaneReads["autopilot"] };
const states = (layer: LayerName, from: PlaneReads) => Object.fromEntries(layerParts(layer, from).map(p => [p.name, p.state]));

describe("What the four layers hold", () => {
  it("takes the state of a part from the plane", () => {
    expect(states("Shell", read)).toMatchObject({ Missions: "on", Scheduled: "on", Apps: "off", "Phone alerts": "apart" });
    expect(states("Kernel", read)).toMatchObject({ Composer: "off", Scheduler: "on", "Handing over": "on", Autopilot: "off", "Model by scores": "trial" });
    expect(states("Kernel", { ...read, autopilot: { status: "running" } as PlaneReads["autopilot"] }).Autopilot).toBe("on");
    expect(states("Shell", { ...read, apps: [{ id: "diy", name: "DIY", version: "1", enabled: true, pinned: true, runtimes: [], toolCount: 0, effects: [] }] }).Apps).toBe("on");
  });

  it("says of each agent whether it can work here, and why not", () => {
    expect(layerParts("Drivers", read)).toEqual([
      { name: "Claude Code", state: "on", text: "It is signed in and ready." },
      { name: "Codex", state: "off", text: "It is switched off." },
      { name: "Codex via OpenRouter", state: "off", text: "It is not signed in." },
      { name: "Cursor CLI", state: "off", text: "It is not set up here. It is an early version, not yet proven on real work." },
    ]);
  });

  it("never shows a failed read as on or off", () => {
    expect(states("Shell", none)).toMatchObject({ Scheduled: "unread", Apps: "unread" });
    expect(states("Kernel", none)).toMatchObject({ "Handing over": "unread", Composer: "unread", Autopilot: "unread" });
    expect(new Set(Object.values(states("Drivers", none)))).toEqual(new Set(["unread"]));
    expect(states("Drivers", { ...read, assistants: null })["Claude Code"]).toBe("unread");
  });

  it("names every part once, with a line about it", () => {
    for (const layer of LAYER_NAMES) {
      const parts = layerParts(layer, read);
      expect(new Set(parts.map(p => p.name)).size).toBe(parts.length);
      expect(parts.every(p => p.text.endsWith("."))).toBe(true);
    }
  });
});

describe("The About page", () => {
  it("opens on the four layers with one chosen, and says nothing is on before it has read it", () => {
    const html = renderToStaticMarkup(<About />);
    expect(html).toContain("About Agentic OS. </span>Four layers.");
    for (const layer of LAYER_NAMES) expect(html).toContain(`<span>${layer}</span>`);
    expect(html).toContain('<h2 id="about-layer-name">Kernel</h2>');
    expect(html).toContain("Reading what is on…");
    expect(html).not.toContain("data-state");
  });

  it("says a part's state in words, and explains only the marks it shows", () => {
    const html = renderToStaticMarkup(<LayerPanel name="Kernel" read={read} />);
    expect(html).toContain('aria-label="Autopilot, Off here"');
    expect(html).toContain("</i>Only watches</li>");
    expect(html).not.toContain("Not built yet");
  });
});
