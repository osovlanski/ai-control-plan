/**
 * p1-3 slice 1 hygiene, findings F1, F2, F3 and F7 of docs/cli/aos-parity.md, plus `aos status`.
 * F1 runs the real `bin` in a child process and pipes its stdout into a JSON parser, the way
 * `aos … --json | jq` is used.
 */
import { exec, execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import type { Comparison } from "../../web/src/api.js";
import { USAGE as MAIN_USAGE } from "../src/main.js";
import { USAGE as RUNTIMES_USAGE } from "../src/runtimes.js";
import { STATUS_ROUTES, USAGE as STATUS_USAGE } from "../src/status.js";
import { USAGE as TASK_USAGE } from "../src/task.js";
import { aos, bearer, bootPlane, TWO_FAKES, type Plane } from "./helpers.js";

const run = promisify(exec);
const BIN = join(dirname(fileURLToPath(import.meta.url)), "../bin/aos.mjs");

let plane: Plane | undefined;
afterEach(async () => { await plane?.close(); plane = undefined; });

describe("F1: the bin prints only the command's output", () => {
  it("bin/aos.mjs … --json pipes into a JSON parser", async () => {
    plane = await bootPlane();
    const id = plane.built.tasks.create({ goal: "Document the parser module" }).taskId;
    const env = { ...process.env, AGENT_PLANE_HOME: plane.home, AOS_API_URL: plane.origin };
    const parse = `node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const v=JSON.parse(s);process.stdout.write(JSON.stringify(Array.isArray(v)?v.map(t=>t.id):Object.keys(v)))})'`;
    const tasks = await run(`node ${JSON.stringify(BIN)} task ls --json | ${parse}`, { env });
    expect(JSON.parse(tasks.stdout)).toEqual([id]);
    const status = await run(`node ${JSON.stringify(BIN)} status --json | ${parse}`, { env });
    expect(JSON.parse(status.stdout)).toContain("/api/health");
  }, 30_000);

  it("reads a comparison from the real bin without changing the task or decision", async () => {
    plane = await bootPlane();
    const id = plane.built.tasks.create({ goal: "Document the parser module" }).taskId;
    const headers = { authorization: `Bearer ${bearer(plane)}` };
    const path = `/api/tasks/${id}`;
    const start = await plane.built.app.inject({
      method: "POST", url: `${path}/parallel`, headers,
      payload: { assistants: ["fake-a", "fake-b"], mode: "compare" },
    });
    expect(start.statusCode, start.body).toBe(200);
    expect(await plane.built.orchestrator.waitForSettled(id)).toBe("WAITING_INPUT");

    const comparison = await plane.built.app.inject({ method: "GET", url: `${path}/comparison`, headers });
    expect(comparison.statusCode).toBe(200);
    const expected = comparison.json<Comparison>();
    expect(expected).toMatchObject({ mode: "compare", decided: null });
    expect(expected.competitors.map(run => run.assistantId).sort()).toEqual(["fake-a", "fake-b"]);

    const env = { ...process.env, AGENT_PLANE_HOME: plane.home, AOS_API_URL: plane.origin };
    const bin = (...args: string[]) => promisify(execFile)(process.execPath, [BIN, "task", "comparison", ...args], { env });
    const result = await bin(id, "--json");
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toEqual(expected);
    const { stdout } = await bin(id);
    expect(stdout).toContain("No comparison decision recorded.");
    for (const run of expected.competitors) expect(stdout).toContain(run.runId);
    expect(plane.built.tasks.get(id)?.state).toBe("WAITING_INPUT");
    expect((await plane.built.app.inject({ method: "GET", url: `${path}/comparison`, headers })).json()).toEqual(expected);
    const winnerRunId = expected.competitors[0]!.runId;
    const resolved = await plane.built.app.inject({
      method: "POST", url: `${path}/comparison/resolve`, headers, payload: { winnerRunId },
    });
    expect(resolved.statusCode, resolved.body).toBe(200);
    expect((await bin(id)).stdout).toContain(`Winner: ${winnerRunId}`);
    await expect(bin("missing")).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("no task missing") });
  }, 30_000);

  it("reads empty and recorded composition history and budget through the real bin", async () => {
    plane = await bootPlane(TWO_FAKES + "composer:\n  enabled: true\n  policy:\n    budget: { maxTokens: 12000 }\n");
    const id = plane.built.tasks.create({ goal: "Document the parser module" }).taskId;
    const headers = { authorization: `Bearer ${bearer(plane)}` };
    const path = `/api/tasks/${id}`;
    const env = { ...process.env, AGENT_PLANE_HOME: plane.home, AOS_API_URL: plane.origin };
    const bin = (...args: string[]) =>
      promisify(execFile)(process.execPath, [BIN, "task", "composition", ...args], { env });
    const empty = await bin(id);
    expect(empty.stdout).toContain("No composition attempts recorded.");
    expect(empty.stdout).toContain("12,000");

    const preview = await plane.built.app.inject({ method: "POST", url: `${path}/compose`, headers, payload: {} });
    expect(preview.statusCode, preview.body).toBe(200);
    const reads = () => Promise.all(["composition", "composition/budget"].map(async suffix => {
      const response = await plane!.built.app.inject({ method: "GET", url: `${path}/${suffix}`, headers });
      expect(response.statusCode, response.body).toBe(200);
      return response.json<unknown>();
    }));
    const [history, budget] = await reads();
    expect(history).toMatchObject({ attempts: expect.arrayContaining([expect.objectContaining({ origin: "preview", outcome: "failed", reason: "disabled" })]) });
    const recorded = await bin(id, "--json");
    expect(recorded.stderr).toBe("");
    expect(JSON.parse(recorded.stdout)).toEqual({ history, budget });
    expect((await bin(id)).stdout).toContain("preview · failed · disabled");
    expect(await reads()).toEqual([history, budget]);
    expect(plane.built.tasks.get(id)?.state).toBe("CREATED");
    await expect(bin("missing")).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("no task missing") });
  }, 30_000);

  it("reads catalog identity and evidence through the real models CLI", async () => {
    plane = await bootPlane();
    const observedAt = new Date().toISOString();
    const insert = plane.db.prepare(
      "INSERT INTO model_catalog (provider, model_id, source, tier, observed_at, catalog_revision, entry_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    for (const provider of ["openai", "cursor"]) {
      const provenance = { source: "local-config", tier: "manual", observedAt, attribution: "test fixture" };
      insert.run(provider, "synthetic-default", provenance.source, provenance.tier, observedAt, "test", JSON.stringify({
        provider, modelId: "synthetic-default", status: "unknown", displayName: "Synthetic model",
        aliases: [`${provider}-fixture`], provenance,
      }));
    }
    const headers = { authorization: `Bearer ${bearer(plane)}` };
    const env = { ...process.env, AGENT_PLANE_HOME: plane.home, AOS_API_URL: plane.origin };
    const bin = (...args: string[]) => promisify(execFile)(process.execPath, [BIN, "models", ...args], { env });
    async function read(path: string) {
      const response = await plane!.built.app.inject({ method: "GET", url: path, headers });
      expect(response.statusCode, response.body).toBe(200);
      return response.json<unknown>();
    }
    const list = await read("/api/models");
    expect(list).toMatchObject({ models: expect.arrayContaining([expect.objectContaining({ modelKey: "openai:synthetic-default" })]) });
    expect(JSON.parse((await bin("ls", "--json")).stdout)).toEqual(list);
    expect((await bin("ls")).stdout).toContain("openai:synthetic-default");
    const detail = await read("/api/models/openai%3Asynthetic-default");
    const shown = await bin("show", "openai:synthetic-default", "--json");
    expect(shown.stderr).toBe("");
    expect(JSON.parse(shown.stdout)).toEqual(detail);
    expect((await bin("show", "openai-fixture")).stdout).toContain("Evidence rows: 1");
    await expect(bin("show", "synthetic-default")).rejects.toMatchObject({
      code: 1, stderr: expect.stringContaining("Use aos models ls to find a provider:modelId."),
    });
    await expect(bin("show", "no-such-model")).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("HTTP 404") });
    await expect(bin("show")).rejects.toMatchObject({ code: 2 });
    expect(await read("/api/models")).toEqual(list);
  }, 30_000);

  it("lists waiting prices and approves only the ones named", async () => {
    plane = await bootPlane();
    const readAt = new Date().toISOString();
    const price = { inputPerMtok: 7, outputPerMtok: 9, cacheReadPerMtok: 1, cacheWritePerMtok: 8 };
    plane.db.prepare("INSERT INTO model_price_readings (provider, source_url, read_at, prices_json) VALUES ('anthropic', 'https://example.test/prices', ?, ?)")
      .run(readAt, JSON.stringify([{ modelId: "claude-test-8", ...price }, { modelId: "claude-test-9", ...price }]));
    const env = { ...process.env, AGENT_PLANE_HOME: plane.home, AOS_API_URL: plane.origin };
    const bin = (...args: string[]) => promisify(execFile)(process.execPath, [BIN, "models", ...args], { env });
    const listed = (await bin("prices")).stdout;
    expect(listed).toContain("input 7 · output 9 · cache read 1 · cache write 8 (USD per million tokens)");
    const digest = /^([0-9a-f]{12}) {2}anthropic:claude-test-8 {2}new$/m.exec(listed)![1]!;
    await expect(bin("approve")).rejects.toMatchObject({ code: 2 });
    await expect(bin("approve", digest, "00000000")).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("Nothing was approved.") });
    expect((await bin("prices")).stdout).toBe(listed);
    expect((await bin("approve", digest)).stdout).toContain("Approved: anthropic:claude-test-8");
    expect(JSON.parse((await bin("prices", "--json")).stdout).priceProposals).toMatchObject([{ modelId: "claude-test-9" }]);
    expect((await bin("refresh")).stdout).toContain("price-seed · ok");
  }, 30_000);

  it("the bin returns the command's exit code", async () => {
    const home = mkdtempSync(join(tmpdir(), "aos-bin-"));
    try {
      await expect(run(`node ${JSON.stringify(BIN)} nope`, { env: { ...process.env, AGENT_PLANE_HOME: home } })).rejects.toMatchObject({ code: 2 });
    } finally { rmSync(home, { recursive: true, force: true }); }
  }, 30_000);
});

describe("F2: a missing credential", () => {
  it("names the path and how to get one, and exits 1", async () => {
    const home = mkdtempSync(join(tmpdir(), "aos-nocred-"));
    try {
      const r = await aos({ home, origin: "http://127.0.0.1:9" }, ["ls"], { env: { AGENT_PLANE_HOME: home } });
      expect(r.code).toBe(1);
      expect(r.err).toContain(`No workspace credential found at ${join(home, "personal", "api-credential.json")}`);
      expect(r.err).toContain("pnpm dev");
      expect(r.err).toContain("--credential <path> or set AOS_CREDENTIAL_FILE");
      expect(r.err).not.toMatch(/ENOENT|lstat/);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
});

describe("F3: provider aliases", () => {
  it("accepts a harness name and lists ids with harness names on a miss", async () => {
    plane = await bootPlane();
    const byId = await aos(plane, ["catalog", "anthropic", "--json"]);
    const byHarness = await aos(plane, ["catalog", "claude-code", "--json"]);
    expect(byHarness.code, byHarness.err).toBe(0);
    expect(JSON.parse(byHarness.out)).toEqual(JSON.parse(byId.out));
    const miss = await aos(plane, ["catalog", "claude"]);
    expect(miss.code).toBe(1);
    expect(miss.err).toContain("claude is not in this build's runtime catalogue");
    expect(miss.err).toContain("anthropic (harness claude-code)");
  });
});

describe("F7: --help states the exit codes", () => {
  it("every group's usage and the top-level usage name them", () => {
    for (const usage of [MAIN_USAGE, RUNTIMES_USAGE, TASK_USAGE, STATUS_USAGE]) expect(usage).toMatch(/Exit codes[^\n]*0 [a-z]+, 1 /);
    expect(MAIN_USAGE).toContain("2 usage");
  });
});

describe("aos status against a real plane", () => {
  it("reads only its routes, --json carries the served reads, and a healthy plane exits 0", async () => {
    plane = await bootPlane();
    plane.built.scheduler.startTimer(); // as apps/api/src/index.ts does; the test boot leaves it off
    const seen = new Set<string>();
    const fetchImpl: typeof fetch = (input, init) => { seen.add(`${init?.method ?? "GET"} ${new URL(String(input)).pathname}`); return fetch(input, init); };
    const r = await aos(plane, ["--json"], { group: "status", fetchImpl });
    expect(r.code, r.err).toBe(0);
    for (const route of seen) expect(STATUS_ROUTES).toContain(route);
    const body = JSON.parse(r.out) as Record<string, unknown>;
    const auth = { authorization: `Bearer ${bearer(plane)}` };
    const health = (await plane.built.app.inject({ method: "GET", url: "/api/health", headers: auth })).json() as Record<string, unknown>;
    expect(body["/api/health"]).toMatchObject({ status: health.status, workspace: health.workspace, migrations: health.migrations });
    expect(body["/api/meta"]).toEqual((await plane.built.app.inject({ method: "GET", url: "/api/meta", headers: auth })).json());
    expect(body.degraded).toEqual([]);
    const text = await aos(plane, [], { group: "status" });
    expect(text.out).toMatch(/^Plane ok · workspace personal · API /);
    expect(text.out).toContain("Assistants: fake-a, fake-b");
    expect((await aos(plane, ["extra"], { group: "status" })).code).toBe(2);
    // A boot that never arms the scheduler is degraded, and says so.
    plane.built.scheduler.stop();
    const unarmed = await aos(plane, [], { group: "status" });
    expect(unarmed.code).toBe(1);
    expect(unarmed.out).toContain("- the scheduler is enabled but not armed");
  });

  it("exits 1 and says why when the plane reports itself unhealthy", async () => {
    plane = await bootPlane();
    const sick: typeof fetch = async (input, init) => {
      const res = await fetch(input, init);
      if (new URL(String(input)).pathname !== "/api/health") return res;
      return new Response(JSON.stringify({ ...(await res.json() as object), status: "degraded" }), { status: 200 });
    };
    const r = await aos(plane, [], { group: "status", fetchImpl: sick });
    expect(r.code).toBe(1);
    expect(r.out).toContain("Plane DEGRADED");
    expect(r.out).toContain("- health is degraded");
  });
});
