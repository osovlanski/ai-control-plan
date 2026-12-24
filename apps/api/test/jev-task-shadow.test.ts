/**
 * Jev at the task-classifier site: shadow only, never on the creation path, and a hard cap that
 * survives a restart. The transport is always a fake; no key and no spend.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb, type Db } from "../src/db/index.js";
import { buildJevTaskReport } from "../src/bin/jev-task-report.js";
import { listDecisions } from "../src/modules/decision.js";
import { createJevTaskShadow } from "../src/modules/jev-task-shadow.js";
import { TaskStore } from "../src/modules/tasks.js";
import { bootRig, type Rig } from "./helpers/composer-cockpit.js";
import { eventually } from "./helpers/wait.js";

const KEY = "FAKE-jev-not-real";
const LEVELS = ["trivial", "small", "moderate", "large", "architectural"];
const HEBREW = "תכנן מחדש את מנגנון ההרשאות בכל השירותים";
const complexity = (top: number) => ({ type: "score", score: top, confidence: 0.8, legend: Object.fromEntries(LEVELS.map((l, i) => [i, l])), probabilities: Object.fromEntries(LEVELS.map((_, i) => [i, i === top ? 0.6 : 0.1])) });
const answers = (over: object = {}) => ({ complexity: complexity(4), high_stakes: { type: "noul", noul: 0.7 }, long_horizon: { type: "noul", noul: 0.4 }, ...over });
const reply = (over: object = {}) => Response.json({ model: "jev-1.16.0", answers: answers(), usage: { input_tokens: 500, output_tokens: 0 }, ...over });

let dir: string; let db: Db; let clock: Date;
const log = { info: vi.fn(), warn: vi.fn() };
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "jev-shadow-"));
  db = openDb(join(dir, "plane.db"));
  clock = new Date("2026-12-23T23:50:00Z");
  vi.stubEnv("JEV_TEST_KEY", KEY);
  log.info.mockClear(); log.warn.mockClear();
});
afterEach(() => { if (db.open) db.close(); rmSync(dir, { recursive: true, force: true }); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

const shadow = (fetch: typeof globalThis.fetch, dailyCapUsd = 0.5) => createJevTaskShadow({ db, log, keyRef: "JEV_TEST_KEY", dailyCapUsd, now: () => clock, fetch });
const task = (goal = HEBREW) => new TaskStore(db).create({ goal }).taskId;
const jevRows = () => listDecisions(db, { site: "task-classifier" }).filter((r) => r.provider === "typesafe");
const ledger = () => db.prepare("SELECT reserved_nano, cost_nano, outcome FROM task_judge_spend ORDER BY id").all() as Array<{ reserved_nano: number; cost_nano: number | null; outcome: string | null }>;
const lastSkip = () => log.info.mock.calls.map(([e]) => e as { outcome: string; reason?: string }).filter((e) => e.outcome === "skipped").at(-1)?.reason;

describe("the answers", () => {
  it("stores all five complexity levels, the reported version and the confidence for a Hebrew goal", async () => {
    const sent = vi.fn<typeof fetch>(async () => reply());
    const id = task();
    await shadow(sent).observe(id, HEBREW, "general");
    const body = JSON.parse(String(sent.mock.calls[0]![1]!.body)) as { model: string; state: object; questions: object };
    expect(body).toMatchObject({ model: "jev-1.16", state: { goal: HEBREW } });
    expect(Object.keys(body.questions)).toEqual(["complexity", "high_stakes", "long_horizon"]);
    expect(jevRows()).toEqual([expect.objectContaining({
      taskId: id, mode: "shadow", modelReported: "jev-1.16.0", inputTokens: 500, degradedReason: null,
      answers: {
        complexity: { kind: "score", value: "architectural", confidence: 0.8, probabilities: { trivial: 0.1, small: 0.1, moderate: 0.1, large: 0.1, architectural: 0.6 } },
        high_stakes: { kind: "noul", value: 0.7 }, long_horizon: { kind: "noul", value: 0.4 },
      },
    })]);
    expect(ledger()).toEqual([{ reserved_nano: expect.any(Number), cost_nano: 21_000, outcome: "answered" }]);
  });

  it("leaves an unanswered question absent, never moderate or 0", async () => {
    await shadow(async () => reply({ answers: answers({ complexity: { type: "score", confidence: 0.5 }, long_horizon: undefined }) })).observe(task(), HEBREW, null);
    expect(jevRows()[0]).toMatchObject({ answers: { high_stakes: { kind: "noul", value: 0.7 } }, degradedReason: "unanswered: complexity, long_horizon" });
    expect(Object.keys(jevRows()[0]!.answers)).toEqual(["high_stakes"]);
  });

  it("sends no secret and stores no goal or vendor message", async () => {
    const goal = `rotate it, password=hunter2hunter2 and ${KEY}`;
    const sent = vi.fn<typeof fetch>(async () => Response.json({ detail: { message: `bad: ${goal}` } }, { status: 422 }));
    await shadow(sent).observe(task(), goal, null);
    const body = String(sent.mock.calls[0]![1]!.body);
    expect(body).not.toContain("hunter2"); expect(body).not.toContain(KEY);
    expect(jevRows()[0]).toMatchObject({ answers: {}, degradedReason: "http-422" });
    expect(JSON.stringify([jevRows(), log.info.mock.calls])).not.toMatch(/rotate it|hunter2|FAKE-jev/);
  });

  it("sends nothing without a usable key", async () => {
    vi.stubEnv("JEV_TEST_KEY", "NAME=value");
    const sent = vi.fn<typeof fetch>();
    await shadow(sent).observe(task(), HEBREW, null);
    expect(sent).not.toHaveBeenCalled(); expect(ledger()).toEqual([]);
  });
});

describe("the cap", () => {
  const ONE = 0.00015; // room for one reservation of this goal, not for two

  it("stops before the request, survives a restart, ignores midnight, and frees up after 24 hours", async () => {
    const sent = vi.fn<typeof fetch>(async () => { throw new Error("lost"); }); // no answer: the reservation stands
    const first = task(); const second = task(); const third = task();
    await shadow(sent, ONE).observe(first, HEBREW, null);
    const reserved = ledger()[0]!.reserved_nano;
    expect(reserved).toBeLessThanOrEqual(ONE * 1e9); expect(reserved * 2).toBeGreaterThan(ONE * 1e9);
    expect(ledger()[0]).toMatchObject({ cost_nano: null, outcome: "failed" });

    db.close(); db = openDb(join(dir, "plane.db")); // restart
    clock = new Date("2026-12-24T00:10:00Z");
    await shadow(sent, ONE).observe(second, HEBREW, null);
    expect(sent).toHaveBeenCalledTimes(1); expect(lastSkip()).toBe("daily-cap");

    clock = new Date("2026-12-24T23:51:00Z");
    await shadow(sent, ONE).observe(third, HEBREW, null);
    expect(sent).toHaveBeenCalledTimes(2);
  });

  it("holds for requests in flight at the same time", async () => {
    const release: Array<() => void> = [];
    const sent = vi.fn<typeof fetch>(() => new Promise((r) => release.push(() => r(reply()))));
    const s = shadow(sent, ONE);
    const all = [task(), task(), task()].map((id) => s.observe(id, HEBREW, null));
    await eventually(() => expect(release).toHaveLength(1));
    release[0]!(); await Promise.all(all);
    expect(sent).toHaveBeenCalledTimes(1);
  });

  it("never goes above $0.50, whatever the caller passes", async () => {
    db.prepare("INSERT INTO task_judge_spend (task_id, sent_at, reserved_nano, cost_nano, outcome) VALUES (?, ?, 500000000, 500000000, 'answered')").run(task(), clock.toISOString());
    const sent = vi.fn<typeof fetch>();
    await shadow(sent, 100).observe(task(), HEBREW, null);
    expect(sent).not.toHaveBeenCalled(); expect(lastSkip()).toBe("daily-cap");
  });

  it("stops when a request cost more than its reservation, using the vendor's own cost", async () => {
    const sent = vi.fn<typeof fetch>(async () => reply({ usage: { input_tokens: 500, output_tokens: 0, cost: 0.01 } }));
    await shadow(sent).observe(task(), HEBREW, null);
    expect(ledger()[0]).toMatchObject({ cost_nano: 10_000_000 });
    await shadow(sent).observe(task(), HEBREW, null);
    expect(sent).toHaveBeenCalledTimes(1); expect(lastSkip()).toBe("price-bound-broken");
  });

  it("asks once per task, and pauses for an hour after three failures", async () => {
    const sent = vi.fn<typeof fetch>(async () => new Response(null, { status: 401 }));
    const id = task();
    await shadow(sent).observe(id, HEBREW, null); await shadow(sent).observe(id, HEBREW, null);
    expect(sent).toHaveBeenCalledTimes(1); expect(lastSkip()).toBe("already-asked");
    for (let i = 0; i < 3; i++) await shadow(sent).observe(task(), HEBREW, null);
    expect(sent).toHaveBeenCalledTimes(3); expect(lastSkip()).toBe("failure-pause");
    clock = new Date(clock.getTime() + 3_600_001);
    await shadow(sent).observe(task(), HEBREW, null);
    expect(sent).toHaveBeenCalledTimes(4);
  });
});

it("the report counts answers beside the rules, and an unpriced request in full", async () => {
  const publish = "npm publish the package";
  await shadow(async () => reply()).observe(task(publish), publish, null);
  await shadow(async () => { throw new Error("lost"); }).observe(task(), HEBREW, null);
  const report = buildJevTaskReport(db, clock);
  expect(report.answers).toMatchObject({ rows: 2, hebrewGoals: 1, complexity: { architectural: 1 }, highStakesAtHalf: { both: 1, onlyJev: 0, onlyRules: 0, neither: 0 }, degraded: { transport: 1 }, models: { "jev-1.16.0": 1 } });
  expect(report.spend).toMatchObject({ requests: 2, countedAtFullReservation: 1 });
  expect(report.spend.last24hUsd).toBeCloseTo((21_000 + ledger()[1]!.reserved_nano) / 1e9, 12);
});

describe("in the server", () => {
  let rig: Rig | undefined;
  afterEach(async () => { await rig?.close(); rig = undefined; });
  const boot = async (mode: "off" | "shadow") => {
    rig = await bootRig({ enabled: false, assistants: { "fake-a": { provider: "fake" } }, configure: (c) => { c.decisions.typesafeApiKeyRef = "JEV_TEST_KEY"; c.decisions.sites["task-classifier"] = { mode, dailyCapUsd: 0.5 }; } });
    return rig;
  };
  const create = (r: Rig) => r.built.app.inject({ method: "POST", url: "/api/tasks", headers: r.auth(), payload: { goal: HEBREW, constraints: ["keep this local"] } });

  it("answers the create request while Jev is still thinking, and leaves the task and its label alone", async () => {
    const r = await boot("shadow");
    let release = () => {};
    const sent = vi.fn<typeof fetch>(() => new Promise((resolve) => { release = () => resolve(reply()); }));
    vi.stubGlobal("fetch", sent);
    const res = await create(r);
    expect(res.statusCode, res.body).toBe(201);
    const { taskId } = res.json<{ taskId: string }>();
    const before = r.built.tasks.get(taskId);
    await eventually(() => expect(sent).toHaveBeenCalledTimes(1));
    expect(String(sent.mock.calls[0]![1]!.body)).not.toContain("keep this local");
    release();
    await eventually(async () => {
      const rows = (await r.built.app.inject({ method: "GET", url: "/api/decisions?site=task-classifier", headers: r.auth() })).json<{ decisions: Array<{ provider: string }> }>().decisions;
      expect(rows.map((d) => d.provider).sort()).toEqual(["rules", "typesafe"]);
    });
    expect(r.built.tasks.get(taskId)).toEqual(before);
  });

  it("sends nothing by default", async () => {
    const r = await boot("off");
    const sent = vi.fn<typeof fetch>(); vi.stubGlobal("fetch", sent);
    expect((await create(r)).statusCode).toBe(201);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sent).not.toHaveBeenCalled();
  });
});
