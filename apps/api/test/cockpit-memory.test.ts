import { afterEach, expect, it, vi } from "vitest";
import { projectName, readInbox, readNotes } from "../src/modules/cockpit-memory.js";
import type { RegistryFederation } from "../src/modules/registry-federation.js";
import { bootRig } from "./helpers/composer-cockpit.js";

const FOLDER = "-home-someone-work-ai-control-plan";
const graph = {
  nodes: [
    { id: `index:${FOLDER}`, name: "plan", type: "index", description: "", degree: 2, ghost: false, project: FOLDER, mtimeMs: Date.parse("2026-12-29T10:00:00Z") },
    { id: "login-test", name: "login-test", type: "project", description: "It needs a fresh database.", degree: 2, ghost: false, project: FOLDER, mtimeMs: Date.parse("2026-12-01T10:00:00Z"), chars: 90 },
    { id: "rollback", name: "rollback", type: "ghost", description: "", degree: 1, ghost: true },
    { id: "lost", name: "lost", type: "project", description: "No place on the map", degree: 0, ghost: false, project: "-home-someone-other" },
  ],
  edges: [{ source: `index:${FOLDER}`, target: "login-test", kind: "index" }, { source: "login-test", target: "rollback", kind: "link" }, { source: "rollback", target: "login-test", kind: "link" }, { source: "login-test", target: "nobody", kind: "link" }],
  layout: { [`index:${FOLDER}`]: { x: 0.5, y: 0.5 }, "login-test": { x: 0, y: 1 }, rollback: { x: 1, y: 0.25 } },
};
const garden = { enabled: true, findings: [
  { id: "1", kind: "ghost", status: "open", nodes: ["rollback", "login-test"], prompt: "a prompt" },
  { id: "2", kind: "stale", status: "open", nodes: ["login-test"] }, { id: "3", kind: "oversized", status: "skipped", nodes: ["login-test"] }, { id: "4", kind: "new kind", status: "open", nodes: ["login-test"] },
] };
const proposal = (over = {}) => ({ proposalId: "p1", seq: 3, sessionId: "s", taskId: "AG-1", kind: "gotcha", name: "fresh-database", description: "The login test needs one.", body: "A shared one fails.",
  target: { bundleId: "ai-control-plan", bundleDigest: "x" }, supersedes: ["login-test"], evidence: { outcome: "success", verificationPassed: true, changedFiles: 2 }, at: "2026-12-30T05:00:00Z", status: "pending", decision: null, ...over });
const inbox = { enabled: true, blocker: null, bundles: ["ai-control-plan"], proposals: [proposal(), proposal({ proposalId: "p2", status: "accepted" }), proposal({ proposalId: "p3", taskId: "../x" })], conflicts: [] };
afterEach(() => vi.unstubAllGlobals());

it("names a note's repository, its place, its links and what to tidy", () => {
  const read = readNotes(graph, garden, ["/home/someone/work/ai-control-plan"]);
  expect(read).toEqual({ checked: true, more: 0, links: [[0, 1], [1, 2]], notes: [
    { name: "ai-control-plan", about: "", project: "ai-control-plan", kind: "index", changedAt: "2026-12-29T10:00:00.000Z", x: 0.5, y: 0.5, tidy: [] },
    { name: "login-test", about: "It needs a fresh database.", project: "ai-control-plan", kind: "note", changedAt: "2026-12-01T10:00:00.000Z", x: 0, y: 1, tidy: ["stale"] },
    { name: "rollback", about: "", project: null, kind: "missing", changedAt: null, x: 1, y: 0.25, tidy: ["ghost"] },
  ] });
  // No folder of the server goes out, also of a repository the plane does not know.
  expect(projectName("-home-someone-other", ["/home/someone/work/ai-control-plan"], undefined)).toBeNull();
  expect(projectName(`${FOLDER}--worktrees-a`, ["/home/someone/work/ai", "/home/someone/work/ai-control-plan"], "a")).toBe("ai-control-plan");
});

it("draws the indexes and the notes with the most links when there are too many", () => {
  const many = Array.from({ length: 450 }, (_, i) => ({ id: `n${i}`, name: `n${i}`, type: i === 0 ? "index" : "project", degree: i, ghost: false, project: "p" }));
  const read = readNotes({ nodes: many, edges: [], layout: Object.fromEntries(many.map(n => [n.id, { x: 0.1, y: 0.1 }])) }, undefined, []);
  expect([read.notes!.length, read.more, read.checked]).toEqual([400, 50, null]);
  expect(read.notes!.slice(0, 2).map(n => n.name)).toEqual(["n0", "n449"]);
});

it("keeps only what waits for a person", () => {
  expect(readInbox(inbox)).toEqual({ on: true, waiting: [{ id: "p1", kind: "gotcha", name: "fresh-database", about: "The login test needs one.", text: "A shared one fails.", taskId: "AG-1",
    into: "ai-control-plan", replaces: ["login-test"], checksPassed: true, at: "2026-12-30T05:00:00.000Z" }] });
  expect(readInbox({ enabled: false, proposals: [] })).toEqual({ on: false, waiting: [] });
  expect([readInbox(undefined), readInbox({}), readNotes(undefined, undefined, []).notes]).toEqual([null, null, null]);
});

it("serves the page with memory.read, without a folder or a prompt in it, and only reads", async () => {
  const federation = { read: () => ({ enabled: true, stale: false, snapshotDigest: null, assets: [] }), sync: async () => ({ ok: true }), recentChanges: () => [] } as unknown as RegistryFederation;
  const rig = await bootRig({ serverDeps: { registryFederation: federation } });
  let up = false;
  const asked: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: URL, init?: RequestInit) => {
    asked.push(`${init?.method ?? "GET"} ${url.pathname}`);
    if (!up) throw new TypeError("fetch failed");
    return url.pathname.endsWith("graph") ? Response.json(graph) : url.pathname.endsWith("garden") ? Response.json(garden) : new Response("no", { status: 500 });
  }));
  try {
    const get = () => rig.built.app.inject({ url: "/api/cockpit/memory", headers: rig.auth() });
    expect((await get()).statusCode).toBe(502);
    up = true;
    const answer = await get();
    expect(answer.json()).toMatchObject({ inbox: null, checked: true, notes: [{ kind: "index" }, { name: "login-test" }, { kind: "missing" }] });
    for (const part of ["-home-", "someone", "a prompt"]) expect(answer.body).not.toContain(part);
    expect([...new Set(asked)]).toEqual(["GET /api/memory/graph", "GET /api/memory/garden", "GET /api/memory/proposals"]);
    expect((await rig.built.app.inject({ url: "/api/cockpit/memory" })).statusCode).toBe(401);
  } finally {
    await rig.built.orchestrator.shutdown();
    await rig.close();
  }
});
