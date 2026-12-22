/**
 * Agentic OS Phase 1, slice D-2: who may close and reopen a workspace, what each request must name, and the local
 * command an operator runs. The command talks to a listening guarded server over HTTP, as it does on the box.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AssistantId } from "@agent-plane/core";
import { credentialPath, readCredential, rotateCredential, rotateNamedCredential, atomicWriteCredential } from "../src/auth/credential-file.js";
import { generateOperateSecret, operateSecretPath, workspaceSecretPath, writeOperateSecretHash } from "../src/auth/operate-secret.js";
import { runWorkspaceCommand, type WorkspaceCommandDeps } from "../src/bin/workspace.js";
import { loadConfig, type ResolvedConfig } from "../src/config.js";
import { openDb, type Db } from "../src/db/index.js";
import { readAdmission, recordAdmission } from "../src/db/workspace-admission.js";
import type { AdmissionStatus } from "../src/modules/admission-drain.js";
import { configureExitProofs, stopExitWatches } from "../src/modules/attempts.js";
import { FakeExitEvidence, setExitEvidence } from "../src/modules/exit-evidence.js";
import { buildGuardedServer, buildServer, type BuiltServer } from "../src/server.js";

const A = "fake-a" as AssistantId;
let home = ""; let config: ResolvedConfig; let db: Db; let peer: Db; let built: BuiltServer; let instant = 0; let secret = ""; let operations = 0;

async function boot(opts: { guarded?: boolean; initialize?: "open" | "closed" | false } = {}) {
  home = mkdtempSync(join(tmpdir(), "admission-control-")); instant = 0;
  config = loadConfig({ AGENT_PLANE_HOME: home });
  config.assistants = { [A]: { provider: "fake" } };
  config.execution.harnessModes.single = true;
  config.policy.approvalMode = "prompt-on-escalation";
  config.scheduler = { ...config.scheduler, enabled: true };
  db = openDb(config.dbPath); peer = openDb(config.dbPath);
  const prior = opts.initialize ?? "open";
  if (prior) {
    recordAdmission(peer, { workspace: config.workspace, operation: `op-${++operations}`, actor: "operator", reason: "fixture", action: "initialize", prior, expected: null });
    if (prior === "open") recordAdmission(peer, { workspace: config.workspace, operation: `op-${++operations}`, actor: "operator", reason: "fixture", action: "reopen", expected: seen() });
  }
  built = (opts.guarded === false ? buildServer : buildGuardedServer)({ config, db, modelCatalogSources: [], now: () => new Date(Date.now() + instant) });
  built.registry.init(); await built.registry.syncAll();
  setExitEvidence(db, new FakeExitEvidence()); configureExitProofs(db, { watchMs: 5 });
  const made = generateOperateSecret("aow_"); secret = made.secret; writeOperateSecretHash(workspaceSecretPath(config.dir), made.hash);
}
const seen = () => readAdmission(peer, config.workspace);
const audit = () => (peer.prepare("SELECT event FROM admission_audit ORDER BY generation").all() as { event: string }[]).map((r) => JSON.parse(r.event).request as Record<string, unknown>);
const main = () => readCredential(credentialPath(config.dir)).secrets.at(-1)!.secret;
const post = (action: string, body: object, token = secret) => built.app.inject({ method: "POST", url: `/api/admission/${action}`, headers: { authorization: `Bearer ${token}` }, payload: body });
const ask = (extra: object = {}) => ({ operation: `req-${++operations}`, reason: "upgrade", expected: seen(), ...extra });
const status = async () => (await built.app.inject({ method: "GET", url: "/api/admission", headers: { authorization: `Bearer ${main()}` } })).json() as AdmissionStatus;
async function until(what: () => boolean, label: string) { for (let i = 0; i < 1500; i++) { if (what()) return; await new Promise((r) => setTimeout(r, 2)); } throw new Error(`timed out waiting for ${label}`); }
/** A session that waits for an approval, so it runs until someone cancels it. */
async function session(): Promise<string> {
  const h = { authorization: `Bearer ${main()}` };
  const res = await built.app.inject({ method: "POST", url: "/api/tasks", headers: h, payload: { goal: "work [FAKE:APPROVAL]" } });
  const id = (peer.prepare("SELECT id FROM tasks ORDER BY created_at DESC LIMIT 1").get() as { id: string }).id;
  expect([res.statusCode, (await built.app.inject({ method: "POST", url: `/api/tasks/${id}/start`, headers: h, payload: {} })).statusCode]).toEqual([201, 200]);
  await until(() => !!peer.prepare("SELECT 1 FROM approvals WHERE state = 'pending'").get(), "the session to wait");
  return id;
}
const cancel = (id: string) => built.app.inject({ method: "POST", url: `/api/tasks/${id}/cancel`, headers: { authorization: `Bearer ${main()}` }, payload: {} });

afterEach(async () => {
  vi.restoreAllMocks();
  await built.orchestrator.shutdown(); await built.app.close();
  if (db.open) { stopExitWatches(db); db.close(); }
  peer.close(); rmSync(home, { recursive: true, force: true });
});

describe("who may move the workspace", () => {
  it.each(["close", "settle", "reopen"])("%s takes only the workspace secret", async (action) => {
    await boot();
    const autopilot = generateOperateSecret(); writeOperateSecretHash(operateSecretPath(config.dir), autopilot.hash);
    const mcp = rotateNamedCredential(config.dir, "mcp", 0);
    const before = audit().length;
    for (const token of [main(), mcp.secret, autopilot.secret]) {
      const res = await post(action, ask({ drainMinutes: 5 }), token);
      expect([res.statusCode, res.json()]).toEqual([403, { error: "workspace.control required" }]);
    }
    expect((await post(action, ask({ drainMinutes: 5 }), "aow_FAKE-secret-not-real")).statusCode).toBe(401);
    expect(audit()).toHaveLength(before);
  });
  it("the workspace secret opens nothing else", async () => {
    await boot();
    for (const [method, url] of [["GET", "/api/admission"], ["POST", "/api/tasks"], ["POST", "/api/autopilot/start"], ["POST", "/api/autopilot/stop"]] as const) {
      expect((await built.app.inject({ method, url, headers: { authorization: `Bearer ${secret}` }, ...(method === "POST" ? { payload: {} } : {}) })).statusCode).toBe(403);
    }
  });
  it("no stored credential can be given the capability", async () => {
    await boot(); const path = credentialPath(config.dir);
    expect(() => rotateCredential(path, 0, ["tasks.read", "workspace.control"])).toThrow(/may not be granted by a stored credential/);
    expect(() => rotateNamedCredential(config.dir, "mcp", 0, ["workspace.control"])).toThrow(/may not be granted/);
    const file = readCredential(path); const good = structuredClone(file);
    file.secrets[0]!.capabilities.push("workspace.control"); atomicWriteCredential(path, file);
    expect(() => readCredential(path)).toThrow(/workspace.control may not be granted/);
    atomicWriteCredential(path, good);
  });
  it("without a stored hash nobody can", async () => {
    await boot(); rmSync(workspaceSecretPath(config.dir));
    expect((await post("close", ask({ drainMinutes: 5 }))).statusCode).toBe(401);
  });
  it("the routes do not exist in the unguarded composition", async () => {
    await boot({ guarded: false });
    expect((await post("close", ask({ drainMinutes: 5 }))).statusCode).toBe(404);
  });
});

describe("what a request must name", () => {
  it("records the operator and the limit, and answers a repeated request from history", async () => {
    await boot(); const body = ask({ drainMinutes: 5 });
    const first = (await post("close", body)).json();
    expect(first).toMatchObject({ generation: 3, replay: false, status: { phase: "closing", canSettle: true, needsOperator: false } });
    expect((await post("close", body)).json()).toMatchObject({ generation: 3, replay: true });
    expect(audit().at(-1)).toMatchObject({ action: "close", actor: expect.stringMatching(/^op_/), reason: "upgrade", drainMinutes: 5 });
    expect((await post("close", { ...body, drainMinutes: 6 })).json()).toMatchObject({ reason: "admission_refused", error: "admission operation conflict" });
  });
  it.each([
    ["an older generation", () => ({ expected: { ...seen(), generation: 1 } })],
    ["another epoch", () => ({ expected: { ...seen(), epoch: "00000000-0000-0000-0000-000000000000" } })],
    ["another workspace", () => ({ expected: { ...seen(), workspace: "other" } })],
    ["no state", () => ({ expected: undefined })],
    ["no reason", () => ({ reason: undefined })],
    ["a sentence as reason", () => ({ reason: "because I say so" })],
    ["no operation", () => ({ operation: undefined })],
    ["no limit", () => ({ drainMinutes: undefined })],
    ["a zero limit", () => ({ drainMinutes: 0 })],
    ["a limit over a day", () => ({ drainMinutes: 1_441 })],
    ["a text limit", () => ({ drainMinutes: "30" })],
  ])("refuses %s and changes nothing", async (_name, change) => {
    await boot();
    const res = await post("close", { ...ask({ drainMinutes: 5 }), ...change() });
    expect([res.statusCode, res.json().reason, seen().phase]).toEqual([409, "admission_refused", "open"]);
  });
  it("skips no step", async () => {
    await boot();
    expect((await post("settle", ask())).statusCode).toBe(409);
    await post("close", ask({ drainMinutes: 5 }));
    expect((await post("reopen", ask())).statusCode).toBe(409);
    expect((await post("settle", ask())).statusCode).toBe(200);
    expect((await post("reopen", ask())).json()).toMatchObject({ status: { phase: "open", deadline: null } });
  });
  it("does not reopen a workspace that was not open before", async () => {
    await boot({ initialize: "closed" });
    expect((await post("reopen", ask())).statusCode).toBe(409);
    expect(seen().phase).toBe("closed");
  });
  it.each(["missing", "damaged"])("moves nothing when the state is %s", async (how) => {
    await boot(how === "missing" ? { initialize: false } : {});
    const body = { operation: "x", reason: "upgrade", expected: null, drainMinutes: 5 };
    if (how === "damaged") peer.exec("UPDATE workspace_admission SET snapshot = '{}'");
    for (const action of ["close", "settle", "reopen"]) expect((await post(action, body)).json()).toMatchObject({ reason: "admission_unknown", status: { phase: "unknown" } });
  });
});

describe("running sessions and the time limit", () => {
  it("lets the session run, asks for the operator once the limit is over, and stops nothing", async () => {
    await boot(); const id = await session();
    await post("close", ask({ drainMinutes: 5 }));
    const refused = await post("settle", ask());
    expect([refused.statusCode, refused.json().reason]).toEqual([409, "outstanding"]);
    expect(await status()).toMatchObject({ phase: "closing", needsOperator: false, deadline: expect.any(String) });
    instant = 5 * 60_000 + 1;
    await built.scheduler.tick();
    const late = await status();
    expect(late).toMatchObject({ phase: "closing", needsOperator: true, canSettle: false });
    expect(late.outstanding.map((o) => o.taskId)).toEqual(late.outstanding.map(() => id));
    expect(peer.prepare("SELECT ended_at, cancel_requested FROM runs WHERE task_id = ?").get(id)).toEqual({ ended_at: null, cancel_requested: 0 });
    await cancel(id); await until(() => !peer.prepare("SELECT 1 FROM runs WHERE ended_at IS NULL").get(), "the session to end");
    expect((await status()).needsOperator).toBe(false);
  });
  it("counts what a reopen would start", async () => {
    await boot(); const h = { authorization: `Bearer ${main()}` };
    await built.app.inject({ method: "POST", url: "/api/tasks", headers: h, payload: { goal: "later" } });
    const id = (peer.prepare("SELECT id FROM tasks").get() as { id: string }).id;
    await built.app.inject({ method: "POST", url: `/api/tasks/${id}/wait`, headers: h, payload: { kind: "time", notBefore: new Date(Date.now() + 3_600_000).toISOString() } });
    expect((await status()).demand).toEqual({ waits: 1, schedules: 0, queuedRuns: 0 });
    await cancel(id);
    expect((await status()).demand).toEqual({ waits: 0, schedules: 0, queuedRuns: 0 });
  });
});

describe("the Autopilot", () => {
  const run = (state: string) => db.prepare("UPDATE autopilot_state SET status = ? WHERE id = 1").run(state);
  it("drains with a close and is not started by a reopen", async () => {
    await boot(); run("running");
    await post("close", ask({ drainMinutes: 5 }));
    expect(built.autopilot.runState()).toBe("draining");
    await post("settle", ask()); await post("reopen", ask());
    expect(seen().phase).toBe("open");
    expect(built.autopilot.runState()).toBe("draining");
  });
  it("keeps running when the close is refused, and a stopped one stays stopped", async () => {
    await boot(); run("running");
    await post("close", ask({ drainMinutes: 0 }));
    expect(built.autopilot.runState()).toBe("running");
    run("stopped"); await post("close", ask({ drainMinutes: 5 }));
    expect(built.autopilot.runState()).toBe("stopped");
  });
});

describe("the operator's command", () => {
  let lines: string[] = [];
  async function command(line: string, d: Partial<WorkspaceCommandDeps> = {}) {
    lines = [];
    if (!built.app.server.listening) await built.app.listen({ port: 0, host: "127.0.0.1" });
    const { port } = built.app.server.address() as { port: number };
    let clock = 0; // each wait is short in real time and long on the command's clock
    return runWorkspaceCommand(line.split(" "), { origin: `http://127.0.0.1:${port}`, reader: main(), secret, print: (l) => lines.push(l), now: () => clock, sleep: async (ms) => { clock += ms; await new Promise((r) => setTimeout(r, 1)); }, ...d });
  }
  const said = () => lines.join("\n");

  it("closes an idle workspace and reopens it at the position it showed", async () => {
    await boot();
    expect(await command("close --minutes 5 --reason upgrade")).toBe(0);
    expect(seen().phase).toBe("closed");
    expect(await command("reopen --reason done --seen 1@x")).toBe(1); expect(seen().phase).toBe("closed");
    expect(await command("status")).toBe(0);
    const at = /position (\S+),/.exec(said())![1]!; expect(at).toBe(`${seen().generation}@${seen().epoch}`);
    expect(await command(`reopen --reason done --seen ${at}`)).toBe(0);
    expect(seen().phase).toBe("open"); expect(said()).toContain("The Autopilot was not started");
    expect(said()).not.toContain(secret);
  });
  it("names the session when the time is up, exits 3, and finishes after the operator cancels it", async () => {
    await boot(); const id = await session();
    expect(await command("close --minutes 5 --reason upgrade")).toBe(3);
    expect(seen().phase).toBe("closing");
    expect(said()).toContain(`task ${id}`); expect(said()).toContain("Nothing was stopped");
    expect(await command("close --minutes 5 --reason upgrade")).toBe(1); expect(said()).toContain("Already closing");
    await cancel(id); await until(() => !peer.prepare("SELECT 1 FROM execution_attempts WHERE state NOT IN ('settled','dropped')").get(), "the attempt to settle");
    expect(await command("wait --minutes 5")).toBe(0);
    expect(seen().phase).toBe("closed");
  });
  it("waits for a session that ends within the limit", async () => {
    await boot(); const id = await session(); let slept = 0;
    let clock = 0;
    expect(await command("close --minutes 5 --reason upgrade", { now: () => clock, sleep: async (ms) => { clock += ms; if (++slept === 2) await cancel(id); await new Promise((r) => setTimeout(r, 20)); } })).toBe(0);
    expect(slept).toBeGreaterThanOrEqual(2);
  });
  it("closes once when the answer is lost", async () => {
    await boot(); let lost = false;
    const flaky: typeof fetch = async (url, init) => { const res = await fetch(url, init); if (String(url).endsWith("/close") && !lost) { lost = true; throw new TypeError("socket closed"); } return res; };
    expect(await command("close --minutes 5 --reason upgrade", { fetch: flaky })).toBe(0);
    expect(audit().map((r) => r.action)).toEqual(["initialize", "reopen", "close", "settle"]);
  });
  it("gives up when the plane does not answer", async () => {
    await boot();
    expect(await command("status", { fetch: async () => { throw new TypeError("refused"); } })).toBe(1);
    expect(said()).toContain("does not answer");
  });
  it("needs the secret", async () => {
    await boot();
    expect(await command("close --minutes 5 --reason upgrade", { secret: undefined })).toBe(1);
    expect(said()).toContain("AOS_WORKSPACE_SECRET"); expect(seen().phase).toBe("open");
  });
  it("says so when the plane is unguarded", async () => {
    await boot({ guarded: false });
    expect(await command("status")).toBe(1); expect(said()).toContain("does not enforce");
  });
  it.each(["", "close", "close --minutes 5", "close --minutes x --reason a", "close --minutes 0 --reason a", "reopen --seen 1@x", "seal", "status now", "close --force"])("refuses '%s' as wrong use", async (line) => {
    await boot();
    expect(await command(line)).toBe(2); expect(seen().phase).toBe("open");
  });
});
