/**
 * The task-title shadow trial: off by default, personal only, capped, bounded in time and count, and
 * never on the creation path. The transport is always a fake; no key and no spend.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildSmallTaskReport, sampleBlindedPairs, writeSample } from "../src/bin/small-task-report.js";
import { loadConfig } from "../src/config.js";
import { openDb, type Db } from "../src/db/index.js";
import { readAdmission, recordAdmission } from "../src/db/workspace-admission.js";
import { createSmallTaskShadow, SMALL_TASK_SHADOW_MODELS, SMALL_TASK_SHADOW_URL } from "../src/modules/small-task-shadow.js";
import { TaskStore } from "../src/modules/tasks.js";
import { bootRig, type Rig } from "./helpers/composer-cockpit.js";
import { eventually } from "./helpers/wait.js";

const KEY = "FAKE-openrouter-not-real";
const HEBREW = "תקן את הבאג בטופס ההתחברות";
const [DEEPSEEK, GEMMA] = SMALL_TASK_SHADOW_MODELS;
const reply = (content = "תיקון טופס ההתחברות", over: object = {}) =>
  Response.json({ model: "vendor/model-1", provider: "Some Host", choices: [{ message: { content } }], usage: { cost: 0.00001, prompt_tokens: 90, completion_tokens: 12 }, ...over });
const fake = (answer: () => Response | Promise<Response> = () => reply()) => vi.fn<typeof fetch>(async () => answer());

let dir: string; let db: Db; let clock: Date;
const log = { info: vi.fn(), warn: vi.fn() };
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "small-task-shadow-"));
  db = openDb(join(dir, "plane.db"));
  clock = new Date("2026-12-26T12:00:00Z");
  vi.stubEnv("TITLE_TEST_KEY", KEY);
  log.info.mockClear(); log.warn.mockClear();
});
afterEach(() => { if (db.open) db.close(); rmSync(dir, { recursive: true, force: true }); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

const shadow = (fetch: typeof globalThis.fetch) => createSmallTaskShadow({ db, log, keyRef: "TITLE_TEST_KEY", now: () => clock, fetch });
const task = (goal = HEBREW) => new TaskStore(db).create({ goal }).taskId;
const rows = () => db.prepare("SELECT * FROM small_task_shadow ORDER BY id").all() as Array<Record<string, unknown>>;
const run = async (sent: typeof fetch, goal = HEBREW) => { const id = task(goal); await shadow(sent).observe(id, goal, null); return id; };
const spent = (nano: number, over: { cost?: number | null; at?: Date } = {}) =>
  db.prepare("INSERT INTO small_task_shadow (task_id, model, sent_at, reserved_nano, cost_nano, outcome) VALUES (?, 'earlier', ?, ?, ?, 'answered')")
    .run(task(), (over.at ?? clock).toISOString(), nano, over.cost === undefined ? nano : over.cost);

describe("the request", () => {
  it("asks both models with the privacy and price bounds, and stores the answers", async () => {
    const sent = fake();
    const goal = `${HEBREW} password=hunter2hunter2 ${KEY} ${"x".repeat(5000)}`;
    const id = await run(sent, goal);
    expect(sent.mock.calls.map(([url]) => url)).toEqual([SMALL_TASK_SHADOW_URL, SMALL_TASK_SHADOW_URL]);
    for (const [, init] of sent.mock.calls) {
      const body = JSON.parse(String(init!.body)) as { messages: Array<{ content: string }> };
      expect(body).toMatchObject({ temperature: 0, max_tokens: 600, reasoning: { enabled: false }, provider: { data_collection: "deny", max_price: { prompt: 0.5, completion: 2 } } });
      expect(body.messages[1]!.content).toHaveLength(2000);
      expect(body.messages[1]!.content).toContain("[REDACTED");
      expect(String(init!.body)).not.toMatch(/hunter2|FAKE-openrouter/);
      expect(init!.redirect).toBe("error");
      expect((init!.headers as Record<string, string>).authorization).toBe(`Bearer ${KEY}`);
    }
    expect(sent.mock.calls.map(([, init]) => (JSON.parse(String(init!.body)) as { model: string }).model)).toEqual([...SMALL_TASK_SHADOW_MODELS]);
    expect(rows()).toEqual([DEEPSEEK, GEMMA].map((model) => expect.objectContaining({
      task_id: id, model, sent_at: clock.toISOString(), outcome: "answered", reason: null, cost_nano: 10_000, model_resolved: "vendor/model-1",
      host: "Some Host", input_tokens: 90, output_tokens: 12, title: "תיקון טופס ההתחברות",
    })));
  });

  it("redacts and bounds the title, and logs no goal or title text", async () => {
    await run(fake(() => reply(`secret title password=hunter2hunter2 ${KEY} ${"t".repeat(900)}`)), "rotate the zebra credential");
    const title = String(rows()[0]!.title);
    expect(title).not.toMatch(/hunter2|FAKE-openrouter/);
    expect(title).toHaveLength(300);
    expect(JSON.stringify([log.info.mock.calls, log.warn.mock.calls])).not.toMatch(/zebra|secret title|hunter2|FAKE-/);
  });

  it.each([
    ["an unset key", ""],
    ["a whole environment line as the key", "NAME=value"],
  ])("sends nothing with %s", async (_name, value) => {
    vi.stubEnv("TITLE_TEST_KEY", value);
    const sent = fake();
    await run(sent);
    expect(sent).not.toHaveBeenCalled(); expect(rows()).toEqual([]);
  });
});

describe("failures", () => {
  it.each([
    ["a 429", () => new Response("slow down", { status: 429 }), "throttled", "http-429"],
    ["a 500", () => new Response("boom", { status: 500 }), "failed", "http-500"],
    ["a timeout", () => { throw new DOMException("late", "TimeoutError"); }, "failed", "timeout"],
    ["a lost connection", () => { throw new Error("lost"); }, "failed", "transport"],
    ["bad JSON", () => new Response("<html>"), "failed", "bad-json"],
    ["an error body", () => Response.json({ error: { code: 502, message: HEBREW } }), "failed", "error-body"],
    ["a throttled error body", () => Response.json({ error: { code: 429 } }), "throttled", "error-body"],
    ["an empty answer", () => reply("  "), "failed", "no-title"],
    ["a choice that carries an error", () => Response.json({ choices: [{ error: { code: 502 }, message: { content: "half a tit" } }] }), "failed", "choice-error"],
    ["a choice that finished in error", () => Response.json({ choices: [{ finish_reason: "error", message: { content: "half a tit" } }] }), "failed", "choice-error"],
    ["a throttled choice", () => Response.json({ choices: [{ error: { code: 429 }, message: { content: "half a tit" } }] }), "throttled", "choice-error"],
    ["a cut answer", () => Response.json({ choices: [{ finish_reason: "length", message: { content: "half a tit" } }] }), "failed", "truncated"],
  ] as const)("records %s as a fixed reason, keeps what it cannot price and does not retry", async (_name, answer, outcome, reason) => {
    const sent = fake(answer);
    await run(sent);
    expect(sent).toHaveBeenCalledTimes(2);
    expect(rows()[0]).toMatchObject({ outcome, reason, title: null });
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("asks once per task and model, and pauses a model for an hour after three failures", async () => {
    const sent = vi.fn<typeof fetch>(async (_url, init) => (String(init!.body).includes(GEMMA) ? new Response(null, { status: 429 }) : reply()));
    const first = await run(sent);
    await shadow(sent).observe(first, HEBREW, null);
    expect(sent).toHaveBeenCalledTimes(2);
    await run(sent); await run(sent);
    await run(sent);
    expect(sent).toHaveBeenCalledTimes(7); // only the model that answers
    expect(rows().at(-1)).toMatchObject({ model: GEMMA, outcome: "skipped", reason: "failure-pause", reserved_nano: 0 });
    clock = new Date(clock.getTime() + 3_600_001);
    await run(sent);
    expect(sent).toHaveBeenCalledTimes(9);
  });
});

describe("the bounds", () => {
  it("reserves before it sends, counts a lost request in full and survives a restart", async () => {
    let atSend = 0;
    await run(vi.fn<typeof fetch>(async () => { atSend ||= Number(rows()[0]!.reserved_nano); throw new Error("lost"); }));
    expect(atSend).toBeGreaterThan(0);
    expect(rows()[0]).toMatchObject({ reserved_nano: atSend, cost_nano: null });

    spent(100_000_000 - 2 * atSend - 1); // room for nothing more
    db.close(); db = openDb(join(dir, "plane.db"));
    const sent = fake();
    await run(sent);
    expect(sent).not.toHaveBeenCalled();
    expect(rows().at(-1)).toMatchObject({ outcome: "skipped", reason: "daily-cap", reserved_nano: 0 });
    clock = new Date(clock.getTime() + 86_400_001);
    await run(sent);
    expect(sent).toHaveBeenCalledTimes(2);
  });

  it("stops when a request cost more than its reservation", async () => {
    spent(1_000, { cost: 2_000 });
    const sent = fake();
    await run(sent);
    expect(sent).not.toHaveBeenCalled();
    expect(rows().at(-1)).toMatchObject({ reason: "price-bound-broken" });
  });

  it("ends after 50 tasks", async () => {
    for (let i = 0; i < 49; i++) spent(1);
    const sent = fake();
    await run(sent); // the 50th, both models
    expect(sent).toHaveBeenCalledTimes(2);
    clock = new Date(clock.getTime() + 2 * 86_400_000);
    await run(sent);
    expect(sent).toHaveBeenCalledTimes(2);
    expect(log.info.mock.calls.at(-1)![0]).toMatchObject({ outcome: "skipped", reason: "trial-over" });
  });

  it("ends 14 days after the first request", async () => {
    const sent = fake();
    await run(sent);
    clock = new Date(clock.getTime() + 14 * 86_400_000 - 1);
    await run(sent);
    expect(sent).toHaveBeenCalledTimes(4);
    clock = new Date(clock.getTime() + 1);
    await run(sent);
    expect(sent).toHaveBeenCalledTimes(4);
  });
});

it("reports per model without task text, and writes a sample that names no model", async () => {
  const sent = vi.fn<typeof fetch>(async (_url, init) => reply(String(init!.body).includes(GEMMA) ? "Fix the\nlogin form" : "תיקון טופס"));
  await run(sent);
  const report = buildSmallTaskReport(db);
  expect(report).toMatchObject({ tasks: 1, models: {
    [DEEPSEEK]: { requests: 1, answeredShare: 1, hosts: { "Some Host": 1 }, mandatory: { oneLineAtMost72: 1, goalLanguage: 1, noSecretOrMarker: 1, all: 1 } },
    [GEMMA]: { mandatory: { oneLineAtMost72: 0, goalLanguage: 0, noSecretOrMarker: 1, all: 0 } },
  } });
  expect(JSON.stringify(report)).not.toContain("תיקון");

  expect(sampleBlindedPairs(db)).toEqual([expect.objectContaining({ goal: HEBREW })]);
  expect(writeSample(db, join(dir, "sample"))).toBe(1);
  const sheet = readFileSync(join(dir, "sample", "pairs.md"), "utf8");
  expect(sheet).toContain("תיקון טופס");
  expect(sheet).not.toMatch(/deepseek|gemma|vendor\/|Some Host/i);
  expect(() => writeSample(db, join(dir, "sample"))).toThrow(/EEXIST/); // never over a rated sheet
});

describe("config", () => {
  const load = (workspace: string, block: string) => {
    mkdirSync(join(dir, workspace), { recursive: true });
    writeFileSync(join(dir, workspace, "config.yaml"), block);
    return loadConfig({ AGENT_PLANE_HOME: dir, AGENT_PLANE_WORKSPACE: workspace }, { checkOnly: true });
  };
  it("accepts a key reference in the personal workspace only", () => {
    expect(load("personal", "smallTaskShadow: { openrouterApiKeyRef: TITLE_TEST_KEY }\n").smallTaskShadow).toEqual({ openrouterApiKeyRef: "TITLE_TEST_KEY" });
    expect(load("personal", "").smallTaskShadow).toBeUndefined();
    expect(() => load("work", "smallTaskShadow: { openrouterApiKeyRef: TITLE_TEST_KEY }\n")).toThrow(/personal workspace only/);
    expect(() => load("personal", "smallTaskShadow: { key: x }\n")).toThrow(/unknown key/);
  });
});

describe("in the server", () => {
  let rig: Rig | undefined;
  afterEach(async () => { await rig?.close(); rig = undefined; });
  const boot = async (options: { on?: boolean; keyRef?: boolean; maintenance?: boolean; guarded?: boolean } = {}) => {
    if (options.on !== false) vi.stubEnv("AOS_SMALL_TASK_SHADOW", "1");
    rig = await bootRig({ enabled: false, assistants: { "fake-a": { provider: "fake" } }, ...(options.maintenance ? { serverDeps: { maintenance: true } } : {}), guarded: options.guarded ?? false,
      configure: (c) => { if (options.keyRef !== false) c.smallTaskShadow = { openrouterApiKeyRef: "TITLE_TEST_KEY" }; } });
    return rig;
  };
  const create = (r: Rig) => r.built.app.inject({ method: "POST", url: "/api/tasks", headers: r.auth(), payload: { goal: HEBREW } });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

  it("answers the create request while the models are still thinking, and leaves the task alone", async () => {
    const r = await boot();
    const release: Array<() => void> = [];
    const sent = vi.fn<typeof fetch>(() => new Promise((resolve) => release.push(() => resolve(reply()))));
    vi.stubGlobal("fetch", sent);
    const res = await create(r);
    expect(res.statusCode, res.body).toBe(201);
    const { taskId } = res.json<{ taskId: string }>();
    const before = r.built.tasks.get(taskId);
    await eventually(() => expect(sent).toHaveBeenCalledTimes(2));
    release.forEach((done) => done());
    await eventually(() => expect(r.db.prepare("SELECT COUNT(*) AS n FROM small_task_shadow WHERE outcome = 'answered'").get()).toEqual({ n: 2 }));
    expect(r.built.tasks.get(taskId)).toEqual(before);
  });

  it.each([["by default", { on: false }], ["without a key reference", { keyRef: false }]] as const)("sends nothing %s", async (_name, options) => {
    const r = await boot(options);
    const sent = fake(); vi.stubGlobal("fetch", sent);
    expect((await create(r)).statusCode).toBe(201);
    await settle();
    expect(sent).not.toHaveBeenCalled();
  });

  it("sends nothing in maintenance mode", async () => {
    const r = await boot({ maintenance: true });
    const sent = fake(); vi.stubGlobal("fetch", sent);
    r.built.tasks.create({ goal: HEBREW });
    await settle();
    expect(sent).not.toHaveBeenCalled();
  });

  it("sends nothing for a review task", async () => {
    const r = await boot();
    const sent = fake(); vi.stubGlobal("fetch", sent);
    const target = new TaskStore(r.db).create({ goal: HEBREW }).taskId;
    const review = r.built.tasks.create({ goal: HEBREW }).taskId;
    // Bound before the hook's setImmediate reads the row, as the review service does in the creating transaction.
    r.db.prepare(
      `INSERT INTO task_reviews (id, target_task_id, review_task_id, base_sha, reviewed_sha, round, requested_assistant_id, require_independent, implementers_json, criteria_json, prompt, diff_truncated, created_at)
       VALUES ('rv', ?, ?, 'a', 'b', 1, 'fake-a', 0, '[]', '[]', 'p', 0, ?)`,
    ).run(target, review, clock.toISOString());
    await settle();
    expect(sent).not.toHaveBeenCalled();
  });

  it.each([["while it holds", false, 2], ["after it changed between create and send", true, 0]] as const)("follows the admission generation %s", async (_name, close, calls) => {
    const r = await boot({ guarded: true });
    const move = (input: Parameters<typeof recordAdmission>[1]) => recordAdmission(r.db, input);
    const who = { workspace: r.config.workspace, actor: "operator", reason: "maintenance" };
    move({ ...who, operation: "op-1", action: "initialize", prior: "open", expected: null });
    move({ ...who, operation: "op-2", action: "reopen", expected: readAdmission(r.db, r.config.workspace) });
    const sent = fake(); vi.stubGlobal("fetch", sent);
    r.built.tasks.onCreated!(new TaskStore(r.db).create({ goal: HEBREW }).taskId);
    if (close) move({ ...who, operation: "op-3", action: "close", expected: readAdmission(r.db, r.config.workspace) });
    await settle();
    expect(sent).toHaveBeenCalledTimes(calls);
  });
});
