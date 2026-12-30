import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb, type Db } from "../src/db/index.js";
import { readFindings, readSessions, readTools, usageDays, type OutsideSession } from "../src/modules/cockpit-usage.js";
import type { RegistryFederation } from "../src/modules/registry-federation.js";
import { bootRig } from "./helpers/composer-cockpit.js";

const NOW = new Date("2026-12-30T08:00:00Z");
const sessions = { sessions: [
  { id: "out", repo: "/home/someone/work/shop", branch: "main", start: "2026-12-30T06:00:00.000Z", toolErrors: 3 },
  { id: "no-start", repo: "/home/someone/work/shop", start: "" },
] };
const skills = { skills: [{ name: "plan-first", kind: "skill", uses: 4 }, { name: "review", kind: "plugin", uses: 9 }, { name: "never", kind: "skill", uses: 0 }] };
const action = (id: string, score: number, status = "open") => ({ id, score, status, title: "In /home/someone", detail: "text", prompt: "a prompt" });
const summary = {
  facts: { topFriction: { repo: "shop", branch: "secret-branch", toolErrors: 7, retries: 4 }, topModel: { model: "claude-opus-4", tokens: 9 } },
  actions: [action("friction-shop", 12), action("denied-tools", 6), action("unused-skills", 8, "skipped"), action("right-size-model", 88), action("verify-compression", 5), action("constructor", 5)],
};
afterEach(() => vi.unstubAllGlobals());

it("keeps counts, kinds and names, and none of Cockpit's sentences", () => {
  expect(readSessions(sessions)).toEqual([{ id: "out", folder: "/home/someone/work/shop", startedAt: "2026-12-30T06:00:00.000Z" }]);
  expect(readTools(skills)).toEqual([{ name: "review", kind: "plugin", uses: 9 }, { name: "plan-first", kind: "skill", uses: 4 }]);
  expect(readFindings(summary)).toEqual([{ kind: "repeats", n: 11, name: "shop" }, { kind: "denied", n: 6 }, { kind: "one-model", n: 88, name: "claude-opus-4" }]);
  // A name that holds a path is not a name.
  expect(readFindings({ ...summary, facts: { topFriction: { repo: "/home/someone", toolErrors: 1, retries: 0 } } })).toEqual([{ kind: "repeats", n: 1 }, { kind: "denied", n: 6 }]);
  expect([readSessions(undefined), readTools({}), readFindings("text")]).toEqual([null, null, null]);
});

describe("missions beside the sessions outside", () => {
  let dir: string, db: Db;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "cockpit-usage-")); db = openDb(join(dir, "test.db")); });
  afterEach(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const run = (id: string, task: string, startedAt: string, session: string | null = null) => {
    db.prepare("INSERT OR IGNORE INTO assistants (id, provider, manifest) VALUES ('a', 'anthropic', '{}')").run();
    db.prepare("INSERT OR IGNORE INTO tasks (id, goal, state, envelope, created_at, updated_at) VALUES (?, 'g', 'DONE', '{}', 'x', 'x')").run(task);
    db.prepare("INSERT INTO runs (id, task_id, assistant_id, provider_session_ref, state, started_at) VALUES (?, ?, 'a', ?, 'ENDED_OK', ?)").run(id, task, session, startedAt);
  };
  const at = { now: NOW, timezone: "Asia/Jerusalem", ownDirs: ["/srv/plane"] };
  const outside = (id: string, startedAt: string, folder = "/home/someone/work/shop"): OutsideSession => ({ id, startedAt, folder });

  it("counts a mission once a day and once in all, by the workspace's own day", () => {
    run("r1", "AG-1", "2026-12-29T10:00:00.000Z"); run("r2", "AG-1", "2026-12-29T12:00:00.000Z");
    // 22:30 UTC is already the 30th in Jerusalem.
    run("r3", "AG-1", "2026-12-29T22:30:00.000Z"); run("r4", "AG-2", "2026-12-30T07:00:00.000Z"); run("r5", "AG-3", "2026-12-10T07:00:00.000Z");
    const read = usageDays(db, null, at);
    expect(read.days).toHaveLength(14);
    expect([read.days[0]!.date, read.days.at(-1)!.date]).toEqual(["2026-12-17", "2026-12-30"]);
    expect(read.days.slice(-2)).toEqual([{ date: "2026-12-29", missions: 1, outside: null }, { date: "2026-12-30", missions: 2, outside: null }]);
    expect(read).toMatchObject({ missions: 2, outside: null, atLeast: false });
  });

  it("does not call the plane's own sessions outside", () => {
    run("r1", "AG-1", "2026-12-30T05:00:00.000Z", "own-run");
    const read = usageDays(db, [outside("own-run", "2026-12-30T05:00:01.000Z"), outside("review", "2026-12-30T05:10:00.000Z", "/srv/plane/worktrees/AG-1"),
      outside("near", "2026-12-30T05:20:00.000Z", "/srv/plane-notes"), outside("old", "2026-12-01T05:20:00.000Z")], at);
    expect(read).toMatchObject({ missions: 1, outside: 1 });
    expect(read.days.at(-1)).toEqual({ date: "2026-12-30", missions: 1, outside: 1 });
  });

  it("says when Cockpit gave as many sessions as it can", () => {
    expect(usageDays(db, Array.from({ length: 200 }, (_, i) => outside(`s${i}`, "2026-12-30T05:00:00.000Z")), at)).toMatchObject({ outside: 200, atLeast: true });
  });
});

it("serves the page with telemetry.read, without a folder, a branch or a prompt in it, and only reads", async () => {
  const federation = { read: () => ({ enabled: true, stale: false, snapshotDigest: null, assets: [] }), sync: async () => ({ ok: true }), recentChanges: () => [] } as unknown as RegistryFederation;
  const rig = await bootRig({ serverDeps: { registryFederation: federation }, now: () => NOW });
  let up = false;
  const asked: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: URL, init?: RequestInit) => {
    asked.push(`${init?.method ?? "GET"} ${url.pathname}${url.search}`);
    if (!up) throw new TypeError("fetch failed");
    return Response.json(url.pathname.endsWith("sessions") ? sessions : url.pathname.endsWith("skills") ? skills : summary);
  }));
  try {
    const get = () => rig.built.app.inject({ url: "/api/cockpit/usage", headers: rig.auth() });
    expect((await get()).statusCode).toBe(502);
    up = true;
    const answer = await get();
    expect(answer.json()).toMatchObject({ missions: 0, outside: 1, atLeast: false, tools: [{ name: "review" }, { name: "plan-first" }], findings: [{ kind: "repeats", n: 11 }, { kind: "denied" }, { kind: "one-model" }] });
    for (const part of ["someone", "secret-branch", "a prompt", '"out"']) expect(answer.body).not.toContain(part);
    await get();
    expect(asked).toHaveLength(6);
    expect(asked.slice(3)).toEqual(["GET /api/retro/sessions?windowHours=336&limit=200", "GET /api/retro/skills?windowHours=336", "GET /api/retro/summary?windowHours=336"]);
    expect((await rig.built.app.inject({ url: "/api/cockpit/usage" })).statusCode).toBe(401);
  } finally {
    await rig.built.orchestrator.shutdown();
    await rig.close();
  }
});
