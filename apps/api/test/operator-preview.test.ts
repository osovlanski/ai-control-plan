/**
 * POST /api/operator/preview (API 2.40): read-only shadow plan. No task, run, approval or provider call;
 * `tasks.read` is enough; goal text is data.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { credentialPath, readCredential, rotateNamedCredential } from "../src/auth/credential-file.js";
import { loadConfig, type ResolvedConfig } from "../src/config.js";
import { openDb, type Db } from "../src/db/index.js";
import { operatorPreview } from "../src/modules/operator-preview.js";
import { buildServer, type BuiltServer } from "../src/server.js";

let root: string; let db: Db; let built: BuiltServer; let config: ResolvedConfig;
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "operator-preview-"));
  config = loadConfig({ AGENT_PLANE_HOME: join(root, "plane") });
  config.assistants = { "fake-claude": { provider: "fake" } };
  db = openDb(config.dbPath);
  built = buildServer({ config, db });
  built.registry.init();
  await built.app.ready();
});
afterEach(async () => { await built.app.close(); db.close(); rmSync(root, { recursive: true, force: true }); });

const main = () => ({ authorization: `Bearer ${readCredential(credentialPath(config.dir)).secrets.at(-1)!.secret}` });
const post = async (headers: Record<string, string>, payload?: unknown) => {
  const r = await built.app.inject({ method: "POST", url: "/api/operator/preview", headers, ...(payload !== undefined ? { payload: payload as object } : {}) });
  return { status: r.statusCode, body: r.json() as Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
};
const rows = (t: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;

describe("operator preview route", () => {
  it("adds a docs phase scored under its own profile, so each part gets a different effort", async () => {
    const r = await post(main(), { goal: "Implement a CSV export for the missions list, add tests, review the implementation and write a short release note." });
    expect(r.status).toBe(200);
    expect(r.body.phases.map((p: { id: string; effort: string | null; modelStatus: string; readOnly: boolean }) =>
      [p.id, p.effort, p.modelStatus, p.readOnly])).toEqual([
      ["code", "high", "no-evidence", false], ["tests", "medium", "no-evidence", false],
      ["review", "medium", "no-evidence", true], ["docs", "low", "no-evidence", false],
    ]);
    expect(r.body.phases.at(-1)).toMatchObject({ dependsOn: ["review"], check: "Check the text names the change and matches the diff" });
  });

  it("decomposes ordered phases, with no proposal, and writes nothing", async () => {
    const before = [rows("tasks"), rows("runs")];
    const r = await post(main(), { goal: "Implement the quota helper, add regression tests, review the diff" });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ mode: "shadow", executes: false, evidenceAsOf: null, decomposition: "ordered-phases", recommendation: "none", reason: "no-baseline-route" });
    expect(r.body.phases.map((p: { id: string; dependsOn: string[] }) => [p.id, p.dependsOn])).toEqual([["code", []], ["tests", ["code"]], ["review", ["tests"]]]);
    expect(r.body.phases.every((p: { proposal: unknown }) => p.proposal === null)).toBe(true);
    expect([rows("tasks"), rows("runs")]).toEqual(before);
  });

  it("answers a Hebrew goal and a summarization goal", async () => {
    expect((await post(main(), { goal: "ממש את העזר, הוסף בדיקות, סקור את השינוי" })).body.decomposition).toBe("ordered-phases");
    const s = await post(main(), { goal: "Summarize the quarterly report" });
    expect(s.body).toMatchObject({ decomposition: "unsupported", phases: [], recommendation: "none" });
  });

  it("withholds the model for an edit the classifier does not call coding, never echoes a free-form goal", async () => {
    const r = operatorPreview("Write the docs and review it", 0);
    expect(JSON.stringify(r)).not.toContain("docs");
    expect(r.phases).toEqual([]);
  });

  it("refuses malformed input with invalid_input", async () => {
    for (const payload of [{}, { goal: "" }, { goal: "  " }, { goal: 7 }, { goal: "x".repeat(4097) }, { goal: "x", repo: "a" }, []]) {
      const r = await post(main(), payload);
      expect([r.status, r.body.reason]).toEqual([400, "invalid_input"]);
    }
  });

  it("needs tasks.read, and refuses without a credential", async () => {
    expect((await post({}, { goal: "x" })).status).toBe(401);
    const narrow = rotateNamedCredential(config.dir, "narrow", 0, ["tasks.create"]).secret;
    expect((await post({ authorization: `Bearer ${narrow}` }, { goal: "x" })).status).toBe(403);
    const mcp = rotateNamedCredential(config.dir, "mcp", 0).secret;
    expect((await post({ authorization: `Bearer ${mcp}` }, { goal: "Summarize it" })).status).toBe(200);
  });
});
