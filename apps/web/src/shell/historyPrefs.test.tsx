import { afterEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { TaskSummary } from "../api.js";
import type { Mission } from "../board/execution.js";
import { MissionHistory } from "./MissionHistory.js";
import {
  EMPTY_PREFS, HISTORY_PREFS_CAP, historyPrefsKey, historyView, neverStarted, baselineSince, markSeen, readHistoryPrefs, setIds, settledGroup, unseenFinished, writeHistoryPrefs,
} from "./historyPrefs.js";

const task = (id: string, state: string, over: Partial<Mission> = {}): Mission => ({
  id, goal: `Goal ${id}`, state, phase: null, profile: "auto", repoPath: null,
  createdAt: "2026-12-16T10:00:00.000Z", updatedAt: "2026-12-16T10:00:00.000Z", ...over,
} as TaskSummary as Mission);
const ask = (id: string) => task(id, "RUNNING", { execution: { awaitingApproval: true, assistants: [], verified: true } });
const running = (id: string) => task(id, "RUNNING", { execution: { awaitingApproval: false, assistants: ["a"], verified: true } });
const memory = () => {
  const values = new Map<string, string>();
  return { values, getItem: (k: string) => values.get(k) ?? null, setItem: (k: string, v: string) => { values.set(k, v); } };
};
const wait = (state: string) => ({ generation: 1, state, kind: "time" as const, reason: "r", notBefore: "2026-12-16T11:00:00.000Z" });

afterEach(() => vi.unstubAllGlobals());

describe("history preferences storage", () => {
  it("keys the list per workspace and round-trips pins and archive", () => {
    const s = memory();
    writeHistoryPrefs("personal", { pinned: ["AG-1"], archived: ["AG-2"], seen: {} }, s);
    expect(s.values.has(historyPrefsKey("personal"))).toBe(true);
    expect(readHistoryPrefs("personal", s)).toEqual({ pinned: ["AG-1"], archived: ["AG-2"], seen: {}, since: undefined });
    expect(readHistoryPrefs("work", s)).toEqual(EMPTY_PREFS);
    expect(historyPrefsKey("")).toBe("agentic-os.mission-history.v1:default");
  });
  it("reads a damaged value as empty and drops non-string ids and duplicates", () => {
    const s = memory();
    s.setItem(historyPrefsKey("w"), "{not json");
    expect(readHistoryPrefs("w", s)).toEqual(EMPTY_PREFS);
    s.setItem(historyPrefsKey("w"), JSON.stringify({ pinned: ["AG-1", 7, "", "AG-1"], archived: "AG-2" }));
    expect(readHistoryPrefs("w", s)).toEqual({ pinned: ["AG-1"], archived: [], seen: {}, since: undefined });
  });
  it("survives absent storage, denied methods and a denied localStorage getter", () => {
    vi.stubGlobal("localStorage", undefined);
    expect(readHistoryPrefs("w")).toEqual(EMPTY_PREFS);
    expect(() => writeHistoryPrefs("w", EMPTY_PREFS)).not.toThrow();
    const blocked = { getItem: () => { throw Error("blocked"); }, setItem: () => { throw Error("blocked"); } };
    expect(readHistoryPrefs("w", blocked)).toEqual(EMPTY_PREFS);
    expect(() => writeHistoryPrefs("w", EMPTY_PREFS, blocked)).not.toThrow();
    Object.defineProperty(globalThis, "localStorage", { configurable: true, get() { throw Error("blocked"); } });
    expect(readHistoryPrefs("w")).toEqual(EMPTY_PREFS);
    expect(() => writeHistoryPrefs("w", EMPTY_PREFS)).not.toThrow();
  });
  it("caps each list, dropping the oldest id", () => {
    const many = Array.from({ length: HISTORY_PREFS_CAP + 5 }, (_, i) => `AG-${i}`);
    const prefs = setIds(EMPTY_PREFS, "archived", many, true);
    expect(prefs.archived).toHaveLength(HISTORY_PREFS_CAP);
    expect(prefs.archived[0]).toBe("AG-5");
    expect(setIds(prefs, "archived", ["AG-5"], false).archived).not.toContain("AG-5");
  });
});

describe("finished, not opened yet", () => {
  const since = "2026-12-16T12:00:00.000Z";
  const done = (id: string, updatedAt: string, state = "COMPLETED") => task(id, state, { updatedAt });
  const prefs = (seen: Record<string, string> = {}) => ({ ...EMPTY_PREFS, since, seen });
  it("round-trips seen times and since, and drops malformed entries", () => {
    const s = memory();
    writeHistoryPrefs("w", { ...EMPTY_PREFS, since, seen: { "AG-1": "2026-12-16T13:00:00.000Z" } }, s);
    expect(readHistoryPrefs("w", s)).toEqual({ pinned: [], archived: [], seen: { "AG-1": "2026-12-16T13:00:00.000Z" }, since });
    s.setItem(historyPrefsKey("w"), JSON.stringify({ seen: { "AG-1": "nope", "AG-2": 5, "": "2026-12-16T13:00:00.000Z" }, since: "x" }));
    expect(readHistoryPrefs("w", s)).toEqual({ pinned: [], archived: [], seen: {}, since: undefined });
  });
  it("caps seen entries and re-opening moves an id to the newest end", () => {
    let p = EMPTY_PREFS;
    for (let i = 0; i < HISTORY_PREFS_CAP + 3; i++) p = markSeen(p, `AG-${i}`, since);
    const s = memory();
    writeHistoryPrefs("w", p, s);
    const read = readHistoryPrefs("w", s).seen;
    expect(Object.keys(read)).toHaveLength(HISTORY_PREFS_CAP);
    expect(read["AG-0"]).toBeUndefined();
    expect(Object.keys(markSeen(p, "AG-5", since).seen).at(-1)).toBe("AG-5");
  });
  it("counts finished missions updated after they were last opened, or after the first read when never opened", () => {
    const tasks = [
      done("NEW", "2026-12-16T13:00:00.000Z"), done("OLD", "2026-12-16T11:00:00.000Z"), done("FAIL", "2026-12-16T13:00:00.000Z", "FAILED"),
      done("CANC", "2026-12-16T13:00:00.000Z", "CANCELLED"), done("OPENED", "2026-12-16T13:00:00.000Z"), done("AGAIN", "2026-12-16T15:00:00.000Z"),
      ask("ASK"), running("RUN"), task("WAIT", "WAITING_INPUT"),
    ];
    const got = unseenFinished(tasks, prefs({ OPENED: "2026-12-16T14:00:00.000Z", AGAIN: "2026-12-16T14:00:00.000Z" })).map(t => t.id);
    expect(got).toEqual(["NEW", "FAIL", "CANC", "AGAIN"]);
    expect(unseenFinished(tasks, markSeen(prefs(), "NEW", "2026-12-16T14:00:00.000Z")).map(t => t.id)).not.toContain("NEW");
  });
  it("takes the baseline from the plane's newest update, not a browser clock", () => {
    expect(baselineSince([done("A", "2026-12-16T11:00:00.000Z"), done("B", "2026-12-16T13:00:00.000Z")])).toBe("2026-12-16T13:00:00.000Z");
    expect(baselineSince([])).toBe("1970-01-01T00:00:00.000Z");
  });
  it("counts nothing before the first read has set since", () => {
    expect(unseenFinished([done("A", "2026-12-16T13:00:00.000Z")], EMPTY_PREFS)).toEqual([]);
  });
});

describe("never started", () => {
  it("is a CREATED mission with no active wait, read from the plane's state", () => {
    expect(neverStarted(task("a", "CREATED"))).toBe(true);
    expect(neverStarted(task("a", "CREATED", { wait: wait("satisfied") }))).toBe(true);
    expect(neverStarted(task("a", "CREATED", { wait: wait("active") }))).toBe(false);
    expect(neverStarted(task("a", "WAITING_RESOURCE"))).toBe(false);
    expect(neverStarted(task("a", "COMPLETED"))).toBe(false);
  });
});

describe("settled missions by day", () => {
  const now = new Date(2026, 11, 23, 0, 30);
  const on = (state: string, at: Date) => settledGroup(task("a", state, { updatedAt: at.toISOString() }), now);
  it("uses this browser's calendar days, not 24-hour spans", () => {
    expect(on("COMPLETED", new Date(2026, 11, 23, 0, 5))).toBe("today");
    expect(on("COMPLETED", new Date(2026, 11, 24, 9, 0))).toBe("today");
    expect(on("FAILED", new Date(2026, 11, 22, 23, 50))).toBe("yesterday");
    expect(on("COMPLETED", new Date(2026, 11, 21, 23, 50))).toBe("earlier");
  });
  it("lists a mission that never started apart, whatever its day", () => {
    expect(on("CREATED", new Date(2026, 11, 23, 0, 5))).toBe("never-started");
  });
});

describe("history view", () => {
  const tasks = [task("done", "COMPLETED"), task("draft", "CREATED"), task("stop", "CANCELLED"), ask("ask"), running("run"), task("queued", "CREATED", { wait: wait("active") })];
  it("puts pins on top, in pin order, but keeps a pinned mission that needs you in Needs you", () => {
    const view = historyView([...tasks, task("done2", "COMPLETED")], { pinned: ["done", "ask", "run", "done2"], archived: [], seen: {} }, false);
    expect(view.groups.map(g => g.key)).toEqual(["pinned", "needs-you", "earlier", "never-started"]);
    expect(view.groups[0]!.rows.map(r => r.task.id)).toEqual(["done2", "run", "done"]);
    expect(view.groups[1]!.rows.map(r => r.task.id)).toEqual(["ask"]);
  });
  it("archives only settled missions, so running and needs-you missions are never hidden", () => {
    const view = historyView(tasks, { pinned: [], archived: ["done", "ask", "run"], seen: {} }, false);
    const shown = view.groups.flatMap(g => g.rows.map(r => r.task.id));
    expect(shown).not.toContain("done");
    expect(shown).toEqual(expect.arrayContaining(["ask", "run"]));
    expect(view.archivedCount).toBe(1);
    const open = historyView(tasks, { pinned: [], archived: ["done"], seen: {} }, true);
    expect(open.groups.at(-1)).toMatchObject({ key: "archived", rows: [{ task: { id: "done" }, archived: true }] });
  });
  it("offers to clean up never-started and cancelled missions only, skipping pins and the archived", () => {
    expect(historyView(tasks, EMPTY_PREFS, false).cleanup).toEqual(["draft", "stop"]);
    expect(historyView(tasks, { pinned: ["draft"], archived: ["stop"], seen: {} }, false).cleanup).toEqual([]);
  });
});

describe("MissionHistory rendering", () => {
  it("shows no row menu until the workspace is known, then one labelled menu button per row", () => {
    const rows = [task("AG-1", "COMPLETED"), task("AG-2", "CREATED")];
    const before = renderToStaticMarkup(<MissionHistory loading={false} error={null} tasks={rows} />);
    expect(before).not.toContain("Options for");
    expect(before).not.toContain("never started");
    vi.stubGlobal("localStorage", undefined);
    const after = renderToStaticMarkup(<MissionHistory loading={false} error={null} tasks={rows} workspace="personal" />);
    expect(after.match(/aria-haspopup="menu"/g)).toHaveLength(2);
    expect(after).toContain('aria-label="Options for Goal AG-1"');
    expect(after).toContain("Archive 1 never started or cancelled");
    expect(after).toContain("saved in this browser only");
  });
  it("offers no menu or cleanup on a failed read", () => {
    const html = renderToStaticMarkup(<MissionHistory loading={false} error="boom" tasks={[task("AG-2", "CREATED")]} workspace="personal" />);
    expect(html).not.toContain("Options for");
    expect(html).not.toContain("never started");
  });
});
