import { afterEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { TaskSummary } from "../api.js";
import type { Mission } from "../board/execution.js";
import { MissionHistory } from "./MissionHistory.js";
import {
  EMPTY_PREFS, HISTORY_PREFS_CAP, historyPrefsKey, historyView, neverStarted, readHistoryPrefs, setIds, writeHistoryPrefs,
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
    writeHistoryPrefs("personal", { pinned: ["AG-1"], archived: ["AG-2"] }, s);
    expect(s.values.has(historyPrefsKey("personal"))).toBe(true);
    expect(readHistoryPrefs("personal", s)).toEqual({ pinned: ["AG-1"], archived: ["AG-2"] });
    expect(readHistoryPrefs("work", s)).toEqual(EMPTY_PREFS);
    expect(historyPrefsKey("")).toBe("agentic-os.mission-history.v1:default");
  });
  it("reads a damaged value as empty and drops non-string ids and duplicates", () => {
    const s = memory();
    s.setItem(historyPrefsKey("w"), "{not json");
    expect(readHistoryPrefs("w", s)).toEqual(EMPTY_PREFS);
    s.setItem(historyPrefsKey("w"), JSON.stringify({ pinned: ["AG-1", 7, "", "AG-1"], archived: "AG-2" }));
    expect(readHistoryPrefs("w", s)).toEqual({ pinned: ["AG-1"], archived: [] });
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

describe("never started", () => {
  it("is a CREATED mission with no active wait, read from the plane's state", () => {
    expect(neverStarted(task("a", "CREATED"))).toBe(true);
    expect(neverStarted(task("a", "CREATED", { wait: wait("satisfied") }))).toBe(true);
    expect(neverStarted(task("a", "CREATED", { wait: wait("active") }))).toBe(false);
    expect(neverStarted(task("a", "WAITING_RESOURCE"))).toBe(false);
    expect(neverStarted(task("a", "COMPLETED"))).toBe(false);
  });
});

describe("history view", () => {
  const tasks = [task("done", "COMPLETED"), task("draft", "CREATED"), task("stop", "CANCELLED"), ask("ask"), running("run"), task("queued", "CREATED", { wait: wait("active") })];
  it("puts pins on top, in pin order, but keeps a pinned mission that needs you in Needs you", () => {
    const view = historyView([...tasks, task("done2", "COMPLETED")], { pinned: ["done", "ask", "run", "done2"], archived: [] }, false);
    expect(view.groups.map(g => g.key)).toEqual(["pinned", "needs-you", "other"]);
    expect(view.groups[0]!.rows.map(r => r.task.id)).toEqual(["done2", "run", "done"]);
    expect(view.groups[1]!.rows.map(r => r.task.id)).toEqual(["ask"]);
  });
  it("archives only missions in Other, so running and needs-you missions are never hidden", () => {
    const view = historyView(tasks, { pinned: [], archived: ["done", "ask", "run"] }, false);
    const shown = view.groups.flatMap(g => g.rows.map(r => r.task.id));
    expect(shown).not.toContain("done");
    expect(shown).toEqual(expect.arrayContaining(["ask", "run"]));
    expect(view.archivedCount).toBe(1);
    const open = historyView(tasks, { pinned: [], archived: ["done"] }, true);
    expect(open.groups.at(-1)).toMatchObject({ key: "archived", rows: [{ task: { id: "done" }, archived: true }] });
  });
  it("offers to clean up never-started and cancelled missions only, skipping pins and the archived", () => {
    expect(historyView(tasks, EMPTY_PREFS, false).cleanup).toEqual(["draft", "stop"]);
    expect(historyView(tasks, { pinned: ["draft"], archived: ["stop"] }, false).cleanup).toEqual([]);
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
