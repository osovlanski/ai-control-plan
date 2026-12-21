import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { atomicWriteCredential, credentialPath, readCredential } from "../src/auth/credential-file.js";
import { loadConfig } from "../src/config.js";
import { openDb, type Db } from "../src/db/index.js";
import { readAdmission, recordAdmission } from "../src/db/workspace-admission.js";
import { buildGuardedServer, type BuiltServer } from "../src/server.js";

let home: string, workspace: string, db: Db, peer: Db, built: BuiltServer;
let full: string, narrow: string;
let between: (() => void) | undefined;
let n = 0;
const owner = () => ({ workspace, operation: "op-" + ++n, actor: "operator", reason: "maintenance" });
function transition(action: "close" | "settle" | "seal" | "reopen") {
  recordAdmission(peer, { ...owner(), action, expected: readAdmission(peer, workspace) });
}
function start() {
  recordAdmission(peer, { ...owner(), action: "initialize", prior: "open", expected: null });
  transition("reopen");
}
const payload = { goal: "fixture", repo: "sample", idempotencyKey: "fixture-request-0001" };
const post = (token: string, body: Record<string, unknown> = payload, url = "/api/tasks") =>
  built.app.inject({ method: "POST", url, headers: { authorization: "Bearer " + token }, payload: body });
function counts() {
  return peer.prepare("SELECT (SELECT count(*) FROM tasks) AS tasks, (SELECT count(*) FROM idempotency_records) AS receipts").get();
}
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "task-admission-"));
  const config = loadConfig({ AGENT_PLANE_HOME: home });
  workspace = config.workspace;
  config.repoAllowlist = [home];
  config.mcp.repos = { sample: home };
  db = openDb(config.dbPath);
  peer = openDb(config.dbPath);
  const path = credentialPath(config.dir);
  const file = readCredential(path);
  full = file.secrets.at(-1)!.secret;
  narrow = randomBytes(32).toString("base64url");
  file.secrets.push({ kid: "k_fixture", capabilities: ["tasks.create"], secret: narrow,
    createdAt: new Date().toISOString(), notAfter: null });
  atomicWriteCredential(path, file);
  built = buildGuardedServer({ config, db, registerExtraRoutes(app) {
    app.addHook("preHandler", async () => { between?.(); });
  } });
  built.registry.init();
});
afterEach(async () => {
  between = undefined;
  await built.app.close();
  peer.close();
  db.close();
  rmSync(home, { recursive: true, force: true });
});

it("preserves auth and rejects missing or malformed state without task or receipt", async () => {
  expect((await post("FAKE-invalid-not-real")).statusCode).toBe(401);
  expect((await post(full)).statusCode).toBe(409);
  start();
  peer.exec("DELETE FROM admission_audit WHERE generation = 1");
  expect((await post(narrow)).json()).toMatchObject({ reason: "admission_blocked", retryable: false });
  expect(counts()).toEqual({ tasks: 0, receipts: 0 });
});

it.each(["ordinary", "narrow"])("rejects delayed %s requests across a complete close and reopen", async kind => {
  start();
  between = () => {
    between = undefined;
    transition("close");
    transition("settle");
    transition("reopen");
  };
  const token = kind === "ordinary" ? full : narrow;
  const stale = await post(token);
  expect(stale.statusCode).toBe(409);
  expect(stale.json()).toMatchObject({ reason: "admission_blocked", retryable: false });
  expect(counts()).toEqual({ tasks: 0, receipts: 0 });
  expect((await post(token)).statusCode).toBe(201);
  expect(counts()).toEqual({ tasks: 1, receipts: 1 });
});

it("allows only completed receipt reads during a hold, including on narrow credentials", async () => {
  start();
  const created = await post(narrow);
  expect(created.statusCode).toBe(201);
  const taskId = created.json().taskId;
  for (const action of ["close", "settle", "seal"] as const) {
    transition(action);
    expect((await post(narrow)).json()).toMatchObject({ taskId, replayed: true });
    expect((await post(full)).statusCode).toBe(409);
    expect((await post(full, { goal: "child" }, "/api/tasks/" + taskId + "/subtasks")).statusCode).toBe(409);
    expect((await post(narrow, { ...payload, idempotencyKey: "fixture-request-0002" })).statusCode).toBe(409);
  }
  peer.exec("UPDATE idempotency_records SET response_json = NULL, completed_at = NULL");
  expect((await post(narrow)).statusCode).toBe(409);
  expect(() => built.tasks.create({ goal: "internal" })).toThrow(/admission/);
  expect(counts()).toEqual({ tasks: 1, receipts: 1 });
});
