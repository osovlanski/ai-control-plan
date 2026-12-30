import { afterEach, expect, it, vi } from "vitest";
import { KeptRead, readCockpitHealth, readJobs, readMemory, readSearch, readSources, readUsage } from "../src/modules/cockpit-health.js";
import type { RegistryFederation } from "../src/modules/registry-federation.js";
import { bootRig } from "./helpers/composer-cockpit.js";

const status = {
  repo: { root: "/home/someone/cockpit" },
  proposals: { pendingCount: 4, emptyDigestStreak: 2, latestDigest: "text of a scan" },
  schedulerJobs: [
    { name: "ai-sync", installed: false, lastExitCode: null, lastRunAt: null, logDir: "~/.cockpit/ai-sync-logs" },
    { name: "ai-trends-scan", installed: true, lastExitCode: 1, lastRunAt: "2026-12-30T00:10:00.000Z", logDir: "~/.cockpit/trends-scan-logs" },
    { name: "someone's own job", installed: true, lastExitCode: 0, lastRunAt: null },
  ],
  toolingHealth: [{ name: "cursor-agent", status: "ok", detail: "logged in as someone@example.com" }, { name: "trends-scan log", status: "err", detail: "check the log" }],
  integrationHealth: [{ id: "reddit", status: "warn", detail: "set REDDIT_CLIENT_ID" }, { id: "github", status: "ok", detail: "token present" }, { id: "youtube", status: "new word" }, { id: "claude", status: "ok", detail: "/home/someone/.claude" }],
};
const garden = { enabled: true, findings: [{ id: "a", kind: "stale", status: "open", title: "Someone's note" }, { id: "b", kind: "stale", status: "skipped" }, { id: "c", kind: "ghost", status: "open" }] };
const usage = { enabled: true, blocker: null, pending: 3, lastDrain: { at: "2026-12-30T05:00:00Z", stopped: "auth-rejected" }, rejected: [{ key: "secret-key" }] };
afterEach(() => vi.unstubAllGlobals());

it("keeps known words, numbers and times, and nothing that Cockpit wrote", () => {
  expect(readJobs(status)).toEqual([
    { name: "ai-trends-scan", installed: true, failed: true, lastRunAt: "2026-12-30T00:10:00.000Z" },
    { name: "ai-sync", installed: false, failed: null, lastRunAt: null },
  ]);
  expect(readSearch(status)).toEqual({ logErrors: true, emptyInARow: 2, waiting: 4 });
  expect(readSources(status)).toEqual([{ id: "github", state: "ok" }, { id: "reddit", state: "limited" }]);
  expect(readMemory(garden)).toEqual({ findings: { orphan: 0, ghost: 1, stale: 1, unindexed: 0, duplicate: 0, oversized: 0 } });
  expect(readUsage(usage)).toEqual({ on: true, waiting: 3, lastSentAt: "2026-12-30T05:00:00.000Z", stopped: true });
});

it("says null for what it can't read, never fine", () => {
  for (const answer of [undefined, null, "text", [], {}]) {
    expect([readJobs(answer), readSearch(answer), readSources(answer), readMemory(answer), readUsage(answer)]).toEqual([null, null, null, null, null]);
  }
  expect(readMemory({ enabled: false, findings: [] })).toEqual({ findings: null });
});

it("asks Cockpit once a minute, and again at once after no answer", async () => {
  let at = Date.parse("2026-12-30T07:00:00Z"), up = false;
  const asked: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: URL) => {
    asked.push(url.pathname);
    if (!up) throw new TypeError("fetch failed");
    return url.pathname === "/api/status" ? new Response("busy", { status: 503 }) : Response.json(url.pathname === "/api/memory/garden" ? garden : usage);
  }));
  const reader = new KeptRead(() => readCockpitHealth("http://127.0.0.1:4100", new Date(at)), () => new Date(at));
  expect(await reader.read()).toBeNull();
  up = true;
  const [one, two] = await Promise.all([reader.read(), reader.read()]);
  expect(one).toBe(two);
  expect(one).toMatchObject({ checkedAt: "2026-12-30T07:00:00.000Z", jobs: null, search: null, sources: null, usage: { on: true }, memory: { findings: { stale: 1 } } });
  // The slow answer is asked for last.
  expect(asked).toEqual(["/api/memory/garden", "/api/control-plane/usage-import", "/api/status", "/api/memory/garden", "/api/control-plane/usage-import", "/api/status"]);
  at += 61_000;
  await reader.read();
  expect(asked).toHaveLength(9);
});

it("serves the page: off, no answer, and an answer with nothing private in it", async () => {
  const federation = { read: () => ({ enabled: true, stale: false, snapshotDigest: null, assets: [] }), sync: async () => ({ ok: true }), recentChanges: () => [] } as unknown as RegistryFederation;
  const rig = await bootRig({ serverDeps: { registryFederation: federation } });
  let up = false;
  const methods = new Set<string>();
  vi.stubGlobal("fetch", vi.fn(async (url: URL, init?: RequestInit) => {
    methods.add(init?.method ?? "GET");
    if (!up) throw new TypeError("fetch failed");
    return Response.json(url.pathname === "/api/status" ? status : url.pathname === "/api/memory/garden" ? garden : usage);
  }));
  try {
    const get = () => rig.built.app.inject({ url: "/api/cockpit/health", headers: rig.auth() });
    expect((await get()).statusCode).toBe(502);
    up = true;
    const answer = await get();
    expect(answer.statusCode).toBe(200);
    expect(answer.json()).toMatchObject({ sources: [{ id: "github", state: "ok" }, { id: "reddit", state: "limited" }], search: { waiting: 4 } });
    for (const text of ["someone", "REDDIT_CLIENT_ID", "text of a scan", "secret-key"]) expect(answer.body).not.toContain(text);
    expect([...methods]).toEqual(["GET"]);
    expect((await rig.built.app.inject({ url: "/api/cockpit/health" })).statusCode).toBe(401);
  } finally {
    await rig.built.orchestrator.shutdown();
    await rig.close();
  }
});
