import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormatsImport from "ajv-formats";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig, type ResolvedConfig } from "../src/config.js";
import { openDb, type Db } from "../src/db/index.js";
import { atomicWriteCredential, credentialPath, readCredential } from "../src/auth/credential-file.js";
import { buildServer, type BuiltServer } from "../src/server.js";

const addFormats = ((addFormatsImport as unknown as { default?: unknown }).default ?? addFormatsImport) as (ajv: Ajv2020) => void;
const statusSchema = JSON.parse(readFileSync(fileURLToPath(new URL("../../../contracts/provider-lab-status/v1/provider-lab-status.schema.json", import.meta.url)), "utf8"));
const statusAjv = new Ajv2020({ strict: true });
addFormats(statusAjv);
const statusValidator = statusAjv.compile(statusSchema);

let home: string;
let stateDir: string;
let db: Db;
let config: ResolvedConfig;
let built: BuiltServer;

async function boot() {
  home = mkdtempSync(join(tmpdir(), "provider-lab-status-"));
  stateDir = join(home, "provider-lab");
  config = loadConfig({ AGENT_PLANE_HOME: home });
  db = openDb(config.dbPath);
  built = buildServer({ config, db, providerLabStateDir: stateDir });
  built.registry.init();
  await built.registry.syncAll();
}

function headers() {
  const credential = readCredential(credentialPath(config.dir)).secrets.at(-1)!.secret;
  return { authorization: `Bearer ${credential}` };
}

function saveState(state: unknown) {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, "autopilot.json"), JSON.stringify(state));
}

afterEach(async () => {
  if (built) { await built.orchestrator.shutdown(); await built.app.close(); }
  if (db?.open) db.close();
  if (home) rmSync(home, { recursive: true, force: true });
  built = undefined as unknown as BuiltServer;
});

describe("Provider Lab status read", () => {
  it("reports missing saved state explicitly without implying an empty pass", async () => {
    await boot();
    const response = await built.app.inject({ method: "GET", url: "/api/provider-lab/status", headers: headers() });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ schemaVersion: "1", state: "not-configured", updatedAt: null, decisions: [] });
    expect(statusValidator(response.json())).toBe(true);
  });

  it("serves only bounded decision summaries and preserves operator approval", async () => {
    await boot();
    saveState({
      decisions: [{
        model: "gemini-3.6-flash", status: "recommend", attempts: 3,
        blockers: [], evidence: ["run-1", "run-2", "run-3"], deferred: ["run-deferred"],
      }],
      recommendations: [{
        model: "gemini-3.6-flash", status: "recommend", attempts: 3, blockers: [],
        evidence: ["run-1", "run-2", "run-3"], deferred: ["run-deferred"],
        report: "/private/home/provider-lab/gemini-3.6-flash/report.md", operatorApproval: "required",
      }],
    });

    const response = await built.app.inject({ method: "GET", url: "/api/provider-lab/status", headers: headers() });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      schemaVersion: "1",
      state: "available",
      decisions: [{
        model: "gemini-3.6-flash", status: "recommend", attempts: 3, blockers: [],
        evidenceCount: 3, deferredCount: 1, recommendation: "operator_approval_required",
      }],
    });
    expect(response.json()).not.toHaveProperty("decisions.0.report");
    expect(response.body).not.toContain("/private/home");
    expect(statusValidator(response.json())).toBe(true);
  });

  it("requires models.read", async () => {
    await boot();
    const file = readCredential(credentialPath(config.dir));
    file.secrets.push({ kid: "k_provider_lab_test", secret: "FAKE-provider-lab-not-real", capabilities: ["registry.read"], createdAt: new Date().toISOString(), notAfter: null });
    atomicWriteCredential(credentialPath(config.dir), file);
    const response = await built.app.inject({
      method: "GET", url: "/api/provider-lab/status",
      headers: { authorization: "Bearer FAKE-provider-lab-not-real" },
    });
    expect(response.statusCode).toBe(403);
  });

  it("fails closed when the recommendation disagrees with its decision", async () => {
    await boot();
    saveState({
      decisions: [{ model: "gemini-3.6-flash", status: "recommend", attempts: 1, blockers: [], evidence: [], deferred: [] }],
      recommendations: [],
    });
    const response = await built.app.inject({ method: "GET", url: "/api/provider-lab/status", headers: headers() });
    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ error: "Provider Lab status is invalid or unavailable" });
  });
});
