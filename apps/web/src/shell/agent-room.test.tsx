import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Assistant, AssistantLifecycle, RuntimeCatalog } from "../api.js";
import { agentChain, agentNames, agentRoom, agentSeats, agentsHeadline, silentText, spentText, splitSeats, vesselWords, windowName, type Seat } from "./agent-room.js";
import { levelTop, Vessel } from "./Vessel.js";

const NOW = Date.parse("2026-12-26T09:00:00Z");
const at = (hours: number) => new Date(NOW + hours * 3_600_000).toISOString();
type Reading = NonNullable<Assistant["quotaObservations"]>[number];
const reading = (bucket: string, usedPercent: number, resets?: number, read = -0.05, account?: string): Reading =>
  ({ scope: { bucket, ...(account ? { account } : {}) }, usedPercent, observedAt: at(read), ...(resets === undefined ? {} : { resetsAt: at(resets) }) });
const agent = (readings: Reading[] | undefined, core: object = {}) =>
  ({ manifest: { core: { auth: { state: "ok" }, reportsLimits: true, ...core }, providerDetail: {} } as unknown as Assistant["manifest"], quotaObservations: readings });
const room = (...readings: Reading[]) => agentRoom(agent(readings), NOW);

describe("what an agent has left", () => {
  it("is what its tightest window has left, shortest window first", () => {
    const r = room(reading("seven_day", 61, 74), reading("five_hour", 38.4, 2));
    expect(r.windows.map((w) => [w.name, w.left])).toEqual([["5 hours", 62], ["Week", 39]]);
    expect(r.tightest?.id).toBe("seven_day");
    expect(r.old).toBe(false);
  });

  it("has no level without a reading, so it is neither empty nor full", () => {
    for (const none of [agentRoom(agent([]), NOW), agentRoom(agent(undefined), NOW), agentRoom({ manifest: null }, NOW)]) {
      expect(none.tightest).toBeNull();
      expect(vesselWords({ label: "Ready", tone: "ok" }, none).label).toBe("No reading");
    }
  });

  it("drops the number of a window that filled up again, and does not call it full", () => {
    const r = room(reading("five_hour", 90, -1, -3), reading("seven_day", 40, 74, -3));
    expect(r.windows.find((w) => w.id === "five_hour")?.left).toBeNull();
    expect(r.tightest?.id).toBe("seven_day");
    expect(room(reading("five_hour", 90, -1, -3)).tightest).toBeNull();
    // Older than a day it is history, and a reading with no reset time does not hold for hours.
    expect(room(reading("five_hour", 90, -30, -33)).windows).toEqual([]);
    expect(room(reading("codex.primary", 20, undefined, -3)).tightest).toBeNull();
  });

  it("marks a level that was read a while ago", () => {
    expect(room(reading("seven_day", 40, 74, -5)).old).toBe(true);
  });

  it("only a full 100% used is nothing left", () => {
    expect(room(reading("five_hour", 99.8, 2)).tightest?.left).toBe(1);
    expect(room(reading("five_hour", 100, 2)).tightest?.left).toBe(0);
    expect(room(reading("five_hour", 104, 2)).tightest?.left).toBe(0);
  });

  it("keeps the newest reading of a window, and none of another account's", () => {
    expect(room(reading("five_hour", 10, 2, -1), reading("five_hour", 70, 2, -0.05, "me")).tightest?.left).toBe(30);
    const mine = agent([reading("five_hour", 95, 2, -0.05, "other"), reading("seven_day", 20, 50, -0.05, "me")], { auth: { state: "ok", account: "me" } });
    expect(agentRoom(mine, NOW).windows.map((w) => w.id)).toEqual(["seven_day"]);
  });

  it("reads the manifest's copy on an older plane", () => {
    expect(agentRoom(agent(undefined, { limits: [{ window: "five_hour", usedPercent: 25 }] }), NOW).tightest?.left).toBe(75);
  });

  it("names the windows we know and leaves the others as they are", () => {
    expect(["five_hour", "seven_day", "seven_day_opus", "codex.primary", "spark.secondary", "extra_usage"].map(windowName))
      .toEqual(["5 hours", "Week", "Week, Opus", "Main limit", "Second limit, spark", "Extra usage"]);
  });
});

describe("the words under a vessel", () => {
  const half = room(reading("five_hour", 50, 2));
  it("put the plane's standing before the level", () => {
    expect(vesselWords({ label: "Disabled", tone: "warn" }, half, at(1)).label).toBe("Routing off");
    expect(vesselWords({ label: "Not ready", tone: "danger" }, half).label).toBe("Not ready");
    expect(vesselWords({ label: "Cooling down", tone: "warn" }, half, at(1)).label).toMatch(/^Resting until /);
    expect(vesselWords({ label: "Ready", tone: "ok" }, half)).toEqual({ label: "50% left", tone: "muted" });
    expect(vesselWords({ label: "Ready", tone: "ok" }, room(reading("five_hour", 82, 2)))).toEqual({ label: "18% left", tone: "warn" });
  });
});

describe("the page's sentence", () => {
  const seat = (name: string, used: number | null, standing = "Ready", read = -0.05): Seat => ({ name, standing, room: used === null ? room() : room(reading("five_hour", used, 2, read)) });
  const say = (seats: Seat[], over: object = {}) => agentsHeadline({ loaded: true, read: true, cooldownsRead: true, seats, ...over });

  it("names who has the most room among current readings of ready agents", () => {
    expect(say([seat("A", 60), seat("B", 20), seat("C", 5, "Disabled"), seat("D", 1, "Cooling down")])).toBe("B has the most room.");
    expect(say([seat("A", 60), seat("B", null)])).toBe("A has 40% left.");
    expect(say([seat("A", 60), seat("B", 60)])).toBe("Two agents are ready.");
    expect(say([seat("A", 60, "Ready", -3), seat("B", null)])).toBe("Two agents are ready.");
    expect(say([seat("A", null)])).toBe("A is ready.");
    expect(say([seat("A", 10, "Not ready")])).toBe("No agent is ready now.");
  });

  it("does not call an agent with nothing left ready, and says until when", () => {
    expect(say([seat("A", 100), seat("B", null)])).toBe("B is ready.");
    expect(say([seat("A", 100), seat("B", 40)])).toBe("B has 60% left.");
    expect(say([seat("A", 100)])).toBe("A has nothing left.");
    expect(say([seat("A", 100), seat("B", 100)])).toBe("Nothing is left right now.");
    expect(spentText([seat("A", 100), seat("B", null), seat("C", 100, "Disabled")], NOW)).toMatch(/^A has nothing left, and fills up again at \d\d:\d\d.*\.$/);
    expect(spentText([seat("A", 99)], NOW)).toBe("");
  });

  it("never says who is free from a read that failed or did not finish", () => {
    const seats = [seat("A", 60), seat("B", 20)];
    expect(say([], { loaded: false })).toBe("Reading agents…");
    expect(say([], { read: false })).toBe("Agents can't be read.");
    expect(say(seats, { cooldownsRead: false })).toBe("Who is free can't be read.");
    expect(say([seat("A", 60, "Enabled")])).toBe("One agent.");
    expect(say([])).toBe("No agents yet.");
  });

  it("counts the agents nobody has a level for", () => {
    expect(silentText([seat("A", 60), seat("B", null)])).toBe("One agent has no reading of what is left.");
    expect(silentText([seat("A", 60)])).toBe("");
  });

  it("tells two agents of one kind apart by their ids", () => {
    const names = agentNames([{ id: "codex", provider: "openai" }, { id: "work", provider: "openai" }, { id: "c", provider: "claude" }, { id: "x", provider: "new" }], new Map([["openai", "Codex"], ["claude", "Claude Code"]]));
    expect([...names.values()]).toEqual(["Codex", "Codex, work", "Claude Code", "x"]);
  });
});

describe("the vessel", () => {
  const draw = (r: ReturnType<typeof room>, over: object = {}) => renderToStaticMarkup(<Vessel room={r} {...over} />);
  it("fills from the floor to the rim of the picture", () => {
    expect(levelTop(0) * 6.4).toBeCloseTo(570.4);
    expect(levelTop(100) * 6.4).toBeCloseTo(80.7);
  });
  it("draws liquid only for a known level above zero, and a mark for every other window", () => {
    const two = draw(room(reading("five_hour", 38, 2), reading("seven_day", 61, 70)));
    expect(two).toContain("vessel-fill");
    expect(two.match(/vessel-mark/g)).toHaveLength(1);
    const empty = draw(room(reading("five_hour", 100, 2)));
    expect(empty).not.toContain("vessel-fill");
    expect(empty).not.toContain("is-unread");
  });
  it("frosts the glass when nobody knows, and says so with a sign", () => {
    expect(draw(room())).toMatch(/is-unread.*<b>\?<\/b>/);
    expect(draw(room(), { resting: true })).toMatch(/is-unread.*vessel-pause/);
  });
});

describe("the checks", () => {
  const base: AssistantLifecycle = { schemaVersion: "1", catalogued: true, configured: true, installed: { state: "present", version: "2.1.9" }, auth: { state: "ok" },
    conformance: { required: false, state: "pass", descriptorVersion: 1, checkedAt: at(-26) }, enablement: { config: true, operator: "none", effective: true },
    readiness: { scope: "request-independent", ready: true, reasons: [] }, requestDependent: [] };
  const chain = (over: Partial<AssistantLifecycle>) => agentChain({ ...base, ...over }, NOW).map((l) => [l.label, l.state]);
  it("are green only for what the plane saw working", () => {
    expect(chain({})).toEqual([["Installed", "ok"], ["Signed in", "ok"], ["Tested", "ok"], ["Routing on", "ok"]]);
    expect(chain({ installed: { state: "unknown" }, auth: { state: "unknown" }, conformance: { ...base.conformance, state: "not-run" }, enablement: { config: true, operator: "disabled", effective: false } }).map(([, state]) => state))
      .toEqual(["none", "none", "none", "none"]);
    expect(chain({ installed: { state: "missing" }, auth: { state: "expired" }, conformance: { ...base.conformance, state: "stale" } }).slice(0, 3))
      .toEqual([["Not installed", "bad"], ["Sign-in expired", "bad"], ["Test is out of date", "wait"]]);
  });
  it("say who turned routing off", () => {
    const off = (config: boolean, operator: "none" | "disabled") => agentChain({ ...base, enablement: { config, operator, effective: false } }, NOW)[3]!.note;
    expect(off(true, "disabled")).toBe("by you");
    expect(off(false, "none")).toBe("in config");
  });
});

describe("the seats the Agents page and Settings share", () => {
  it("leave out an agent nobody signed in to, unless that is all there is", () => {
    const s = (id: string, state?: "ok" | "missing" | "expired") => ({ id, a: { lifecycle: state && { auth: { state } } as AssistantLifecycle } });
    const names = (split: ReturnType<typeof splitSeats<ReturnType<typeof s>>>) => [split.working.map((x) => x.id), split.signedOut.map((x) => x.id)];
    // A sign-in that ran out was in use, so it keeps its place.
    expect(names(splitSeats([s("claude", "ok"), s("codex", "expired"), s("router", "missing"), s("old")]))).toEqual([["claude", "codex", "old"], ["router"]]);
    expect(names(splitSeats([s("claude", "missing"), s("router", "missing")]))).toEqual([["claude", "router"], []]);
  });
  const made = (id: string) => ({ id, provider: "codex", enabled: true, ...agent([reading("codex.primary", 30, 2)]) }) as unknown as Assistant;
  it("carry the catalogue's name and what is left, and only a cooldown that still holds", () => {
    const catalog = { runtimes: [{ provider: "codex", label: "Codex" }] } as unknown as RuntimeCatalog;
    const rest = (until: string) => agentSeats([made("codex")], [{ assistantId: "codex", reason: "limit", until }], catalog, NOW)[0]!;
    expect(rest(at(-1))).toMatchObject({ name: "Codex", cooldown: undefined, words: { label: "70% left" } });
    expect(rest(at(1)).cooldown?.reason).toBe("limit");
    expect(agentSeats([made("codex")], [], null, NOW)[0]!.name).toBe("codex");
  });
});
