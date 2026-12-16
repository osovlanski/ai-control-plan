import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../api/src/config.js";
import { runtimeCatalogProjection } from "../../api/src/modules/runtime-lifecycle.js";
import { api, type AssistantLifecycle, type RuntimeCatalog } from "../src/api.js";
import {
  agentStanding, agentTally, connectionChip, FIT_CHIP, labCandidateStanding, quotaChip, probeEvidence, lifecycleDigest, authText, configEntry, configSnippet, conformanceText, enablementText, installedText, statusTone, suggestedAssistantId, unconfiguredRuntimes,
} from "../src/shell/runtime-registry.js";

afterEach(() => vi.unstubAllGlobals());

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "../../../contracts/agent-runtime/v1/fixtures/valid");
const fixture = <T>(name: string): T => JSON.parse(readFileSync(join(FIXTURES, name), "utf8")) as T;

describe("runtime registry client routes", () => {
  it.each([
    ["runtimeCatalog", () => api.runtimeCatalog(), "/api/runtimes/catalog", undefined],
    ["testAssistant", () => api.testAssistant("personal claude"), "/api/assistants/personal%20claude/test", "POST"],
    ["disableAssistant", () => api.disableAssistant("a"), "/api/assistants/a/disable", "POST"],
    ["enableAssistant", () => api.enableAssistant("a"), "/api/assistants/a/enable", "POST"],
  ] as const)("%s calls exactly its agent-runtime v1 route", async (_name, call, url, method) => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("{}"));
    vi.stubGlobal("fetch", fetchMock);
    await call();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![0]).toBe(url);
    expect((fetchMock.mock.calls[0]![1] as RequestInit | undefined)?.method).toBe(method);
    // No body: these routes take none, and the UI never sends configuration.
    expect((fetchMock.mock.calls[0]![1] as RequestInit | undefined)?.body).toBeUndefined();
  });

  it("surfaces the plane's 409 text for a test already running", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: "a test of a is already running" }), { status: 409 })));
    await expect(api.testAssistant("a")).rejects.toThrow("a test of a is already running");
  });
});

describe("Add a runtime", () => {
  const catalog = fixture<RuntimeCatalog>("catalog-minimal.json");

  it("lists only catalogue providers that no assistant is configured for, in catalogue order", () => {
    expect(unconfiguredRuntimes(catalog.runtimes, ["openai"]).map((r) => r.provider)).toEqual(["agy"]);
    expect(unconfiguredRuntimes(catalog.runtimes, []).map((r) => r.provider)).toEqual(["openai", "agy"]);
    expect(unconfiguredRuntimes(catalog.runtimes, ["openai", "agy"])).toEqual([]);
  });

  it("suggests an id no configured assistant uses", () => {
    expect(suggestedAssistantId("cursor", ["personal-claude"])).toBe("cursor");
    expect(suggestedAssistantId("cursor", ["cursor", "cursor-2"])).toBe("cursor-3");
  });

  it("the snippet is a config entry with provider and enabled only", () => {
    expect(configSnippet("cursor", ["cursor"])).toBe("assistants:\n  cursor-2:\n    provider: cursor\n    enabled: true");
  });

  it("the entry is the snippet without its assistants: line", () => {
    expect(configSnippet("cursor", [])).toBe(`assistants:\n${configEntry("cursor", [])}`);
    expect(configEntry("cursor", ["cursor"])).toBe("  cursor-2:\n    provider: cursor\n    enabled: true");
  });

  it.each(runtimeCatalogProjection().runtimes.map((r) => r.provider))("the plane's own config loader accepts the %s entry pasted under an existing assistants: key", (provider) => {
    const home = mkdtempSync(join(tmpdir(), "acp-entry-"));
    try {
      mkdirSync(join(home, "personal"), { mode: 0o700 });
      const existing = { personal: { provider: "fake", enabled: true } };
      writeFileSync(join(home, "personal", "config.yaml"), `assistants:\n  personal:\n    provider: fake\n    enabled: true\n${configEntry(provider, ["personal"])}\n`);
      const config = loadConfig({ AGENT_PLANE_HOME: home });
      const id = suggestedAssistantId(provider, ["personal"]);
      expect(config.assistants).toEqual({ ...existing, [id]: { provider, enabled: true } });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it.each(runtimeCatalogProjection().runtimes.map((r) => r.provider))("the plane's own config loader accepts the %s snippet as written", (provider) => {
    const home = mkdtempSync(join(tmpdir(), "acp-snippet-"));
    try {
      mkdirSync(join(home, "personal"), { mode: 0o700 });
      writeFileSync(join(home, "personal", "config.yaml"), `${configSnippet(provider, [])}\n`);
      const config = loadConfig({ AGENT_PLANE_HOME: home });
      expect(config.assistants).toEqual({ [provider]: { provider, enabled: true } });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("lifecycle text", () => {
  const lifecycles = readdirSync(FIXTURES).filter((f) => f.startsWith("lifecycle-")).map((f) => [f, fixture<AssistantLifecycle>(f)] as const);

  it.each(lifecycles)("%s renders every state without inventing one", (_f, l) => {
    for (const text of [installedText(l.installed), authText(l.auth), conformanceText(l.conformance), enablementText(l.enablement)]) {
      expect(text).not.toMatch(/undefined|null|NaN/);
    }
  });

  it("names the version a conformance result is for and whether it gates routing", () => {
    expect(conformanceText({ required: false, state: "pass", descriptorVersion: 1, cliVersion: "2.1.0" })).toBe("passed · for CLI 2.1.0 · descriptor v1 · not required for routing");
    expect(conformanceText({ required: true, state: "stale", descriptorVersion: 1 })).toContain("required before routing");
  });

  it("keeps an unprobed install apart from a missing one, and auth apart from install", () => {
    expect(installedText({ state: "unknown" })).toBe("not probed yet");
    expect(installedText({ state: "missing" })).toBe("CLI did not run");
    expect(installedText({ state: "present", version: "1.2.3" })).toBe("installed · 1.2.3");
    expect(authText({ state: "unknown" })).toBe("unknown · no manifest yet");
    expect(authText({ state: "ok", source: "provider-api" })).toBe("ok · evidence: provider-api");
  });

  it("shows config and operator enablement separately", () => {
    expect(enablementText({ config: false, operator: "none", effective: false })).toBe("config disabled · no operator override");
    expect(enablementText({ config: true, operator: "disabled", effective: false })).toBe("config enabled · disabled by operator");
  });

  it("tones never read a not-run or unsupported check as a pass", () => {
    expect(statusTone("pass")).toBe("ok");
    expect(statusTone("not-run")).toBe("warn");
    expect(statusTone("unsupported")).toBe("muted");
    expect(statusTone("unavailable")).toBe("danger");
  });
});

describe("compact Agents row", () => {
  const lifecycles = readdirSync(FIXTURES).filter((f) => f.startsWith("lifecycle-")).map((f) => [f, fixture<AssistantLifecycle>(f)] as const);

  it.each(lifecycles)("%s: standing and digest follow the served lifecycle", (_f, l) => {
    const standing = agentStanding(l, l.enablement.config);
    if (!l.enablement.effective) expect(standing.label).toBe("Disabled");
    else expect(standing.label).toBe(l.readiness.ready ? "Ready" : "Not ready");
    expect(lifecycleDigest(l)).not.toMatch(/undefined|null|NaN/);
  });

  it("never calls an effectively disabled or not-ready runtime ready", () => {
    const base = fixture<AssistantLifecycle>("lifecycle-ready.json");
    expect(agentStanding({ ...base, enablement: { config: true, operator: "disabled", effective: false } }, true)).toEqual({ label: "Disabled", tone: "warn" });
    expect(agentStanding({ ...base, readiness: { ...base.readiness, ready: false, reasons: ["sign-in missing"] } }, true)).toEqual({ label: "Not ready", tone: "danger" });
  });

  it("falls back to the config flag when the plane serves no lifecycle", () => {
    expect(agentStanding(undefined, true).label).toBe("Enabled");
    expect(agentStanding(undefined, false).label).toBe("Disabled");
  });

  it("digest keeps a stale or failed test apart from a pass", () => {
    const base = fixture<AssistantLifecycle>("lifecycle-ready.json");
    expect(lifecycleDigest({ ...base, conformance: { ...base.conformance, state: "stale" } })).toContain("test stale");
    expect(lifecycleDigest({ ...base, conformance: { ...base.conformance, state: "fail" } })).toContain("test failed");
    expect(lifecycleDigest({ ...base, conformance: { ...base.conformance, state: "not-run" } })).toContain("not tested");
  });

  it("tally counts the standings shown", () => {
    expect(agentTally(["Ready", "Ready", "Not ready", "Disabled"])).toBe("4 agents · 2 ready · 1 not ready · 1 disabled");
    expect(agentTally(["Ready"])).toBe("1 agent · 1 ready");
  });
});

describe("Agents row signals", () => {
  it("connection is ok, failed or unknown, and never green without evidence", () => {
    expect(connectionChip(undefined, { state: "ok" })).toMatchObject({ label: "auth: ok", tone: "ok" });
    expect(connectionChip({ state: "expired" }, { state: "ok" })).toMatchObject({ label: "auth: failed", tone: "danger" });
    expect(connectionChip({ state: "missing" }, undefined)).toMatchObject({ label: "auth: failed", tone: "danger" });
    expect(connectionChip({ state: "unknown" }, undefined)).toMatchObject({ label: "auth: unknown", tone: "muted" });
    expect(connectionChip(undefined, undefined)).toMatchObject({ label: "auth: unknown", tone: "muted" });
  });

  it("quota comes from an active cooldown first, then reported limits, else unknown", () => {
    const limits = [{ window: "5h", usedPercent: 42.4 }, { window: "weekly", usedPercent: 85 }];
    expect(quotaChip({ cooldown: { reason: "limit", until: "2030-01-01T00:00:00Z" }, cooldownsRead: true, reportsLimits: true, limits }))
      .toMatchObject({ label: "quota: cooling down", tone: "warn" });
    expect(quotaChip({ cooldownsRead: true, reportsLimits: true, limits })).toMatchObject({ label: "quota: 85% used", tone: "warn" });
    expect(quotaChip({ cooldownsRead: true, reportsLimits: true, limits: [limits[0]!] })).toMatchObject({ label: "quota: 42% used", tone: "ok" });
    expect(quotaChip({ cooldownsRead: true, reportsLimits: true, limits: [{ window: "5h", usedPercent: 100 }] })).toMatchObject({ label: "quota: exhausted", tone: "danger" });
    expect(quotaChip({ cooldownsRead: false, reportsLimits: true, limits })).toMatchObject({ label: "quota unknown", tone: "muted" });
  });

  it("quota unknown says why: no probe, probe off, or on without a reading", () => {
    const base = { cooldownsRead: true } as const;
    // (a) the runtime reports no limits at all
    expect(quotaChip({ ...base, reportsLimits: false, limits: [{ window: "5h", usedPercent: 10 }] })).toMatchObject({ label: "quota unknown: no probe", tone: "muted" });
    expect(quotaChip({ ...base, reportsLimits: false, probe: { read: true, probesEnabled: true, probe: { outcome: "unsupported", ageMs: 1000 } } }).label).toBe("quota unknown: no probe");
    // scheduler status unreadable: the reason is unknown too
    expect(quotaChip({ ...base, reportsLimits: true, probe: { read: false, probesEnabled: false } }).label).toBe("quota unknown");
    expect(quotaChip({ ...base, reportsLimits: true }).label).toBe("quota unknown");
    // (b) probe exists but scheduler.quotaProbe is off
    expect(quotaChip({ ...base, reportsLimits: true, probe: { read: true, probesEnabled: false } })).toMatchObject({ label: "quota unknown: probe off", tone: "muted" });
    // (c) on, no attempt yet
    expect(quotaChip({ ...base, reportsLimits: true, probe: { read: true, probesEnabled: true } })).toMatchObject({ label: "quota unknown: no reading yet", tone: "muted" });
    // (c) on, last attempt failed: classified outcome and age
    const failed = quotaChip({ ...base, reportsLimits: true, probe: { read: true, probesEnabled: true, probe: { outcome: "unauthorized", ageMs: 7 * 60_000, detail: "token rejected" } } });
    expect(failed).toMatchObject({ label: "quota unknown: probe unauthorized", tone: "muted" });
    expect(failed.title).toContain("7 min ago");
    expect(failed.title).toContain("token rejected");
    // (c) on, last attempt ok but nothing usable: still not green
    expect(quotaChip({ ...base, reportsLimits: true, probe: { read: true, probesEnabled: true, probe: { outcome: "ok", ageMs: 1000 } } })).toMatchObject({ label: "quota unknown: no reading yet", tone: "muted" });
    // a real reading beats all of it
    expect(quotaChip({ ...base, reportsLimits: true, limits: [{ window: "5h", usedPercent: 30 }], probe: { read: true, probesEnabled: false } })).toMatchObject({ label: "quota: 30% used", tone: "ok" });
  });

  it("probeEvidence reads one assistant's row from the scheduler status; null is a failed read", () => {
    expect(probeEvidence(null, "a")).toEqual({ read: false, probesEnabled: false });
    expect(probeEvidence({ probesEnabled: true, probes: [{ assistantId: "a", outcome: "unavailable", ageMs: 5 }] }, "a")).toEqual({ read: true, probesEnabled: true, probe: { outcome: "unavailable", ageMs: 5 } });
    expect(probeEvidence({ probesEnabled: true, probes: [] }, "a")).toEqual({ read: true, probesEnabled: true });
  });

  it("fit is always left to the router", () => {
    expect(FIT_CHIP).toMatchObject({ label: "fit: decided per mission", tone: "muted" });
  });

  it("a Lab candidate is configured only when a configured runtime serves that model", () => {
    const models = new Set(["fake-1"]);
    expect(labCandidateStanding("fake-1", models).label).toBe("Served by a configured runtime");
    expect(labCandidateStanding("gemini-3.6-flash", models)).toMatchObject({ label: "Lab evidence. Not a configured runtime", tone: "warn" });
    expect(labCandidateStanding("gemini-3.6-flash", null).label).toBe("Configured runtime unknown");
  });
});
