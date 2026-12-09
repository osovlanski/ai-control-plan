import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { startFakeIssuer } from "@agent-plane/oidc/testing";
import { createGateway, type GatewayOptions } from "../src/gateway.js";
import { loadConfig } from "../../api/src/config.js";
import { credentialPath, readCredential, rotateNamedCredential } from "../../api/src/auth/credential-file.js";
import { openDb } from "../../api/src/db/index.js";
import { buildServer } from "../../api/src/server.js";
import { httpClient } from "../../cli/src/client.js";
import { runTask } from "../../cli/src/task.js";

const APP = "http://127.0.0.1:5176";
const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "test", GIT_AUTHOR_EMAIL: "test@example.invalid", GIT_COMMITTER_NAME: "test", GIT_COMMITTER_EMAIL: "test@example.invalid" };

describe("local public-web gateway proof", () => {
  let root: string | undefined;
  let planeApp: Awaited<ReturnType<typeof buildServer>> | undefined;
  let planeDb: ReturnType<typeof openDb> | undefined;
  let gatewayApp: ReturnType<typeof createGateway>["app"] | undefined;
  let issuer: Awaited<ReturnType<typeof startFakeIssuer>> | undefined;

  afterEach(async () => {
    await gatewayApp?.close(); gatewayApp = undefined;
    await planeApp?.app.close(); planeApp = undefined;
    planeDb?.close(); planeDb = undefined;
    await issuer?.close(); issuer = undefined;
    if (root) rmSync(root, { recursive: true, force: true });
    root = undefined;
  });

  // The HTTP, OIDC and stop/restore steps can exceed Vitest’s default on a single CPU.
  it("owner-authenticates, creates and starts a task, approves explicitly, reconnects to the same run, rejects unauthenticated access, and supports CLI-style readback", async () => {
    root = mkdtempSync(join(tmpdir(), "gateway-poc-"));
    const planeHome = join(root, "plane"); const repo = join(root, "repo");
    mkdirSync(planeHome); mkdirSync(repo); writeFileSync(join(repo, "README.md"), "fake repo\n");
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: repo, env: GIT_ENV });

    const config = loadConfig({ AGENT_PLANE_HOME: planeHome });
    config.assistants = { "fake-claude": { provider: "fake" } };
    config.repoAllowlist = [repo]; config.mcp = { repos: { personal: repo } };
    config.policy.approvalMode = "prompt-on-escalation"; config.execution.harnessModes.single = true;
    planeDb = openDb(config.dbPath); planeApp = buildServer({ config, db: planeDb });
    planeApp.registry.init(); await planeApp.registry.syncAll();
    const planeOrigin = await planeApp.app.listen({ host: "127.0.0.1", port: 0 });
    const credential = rotateNamedCredential(config.dir, "gateway", 0, ["tasks.read", "events.read", "events.stream", "tasks.create", "tasks.route", "tasks.start", "approvals.respond", "tasks.cancel"]);

    issuer = await startFakeIssuer({ clientId: "FAKE-gateway-client-not-real", clientSecret: "FAKE-gateway-secret-not-real" });
    const auditEntries: Array<{ at: string; actor: string; operation: string; outcome: string }> = [];
    const reserve = createServer(); await new Promise<void>((resolve) => reserve.listen(0, "127.0.0.1", resolve));
    const gatewayPort = (reserve.address() as AddressInfo).port; await new Promise<void>((resolve, reject) => reserve.close((err) => err ? reject(err) : resolve()));
    const gatewayOrigin = `http://127.0.0.1:${gatewayPort}`;
    const appOrigin = APP;
    const gatewayOptions: GatewayOptions = {
      appOrigin, apiOrigin: gatewayOrigin, upstreamOrigin: planeOrigin, upstreamToken: credential.secret, upstreamCapabilities: credential.capabilities,
      repositories: { personal: repo }, owner: { issuer: issuer.issuer, subject: "FAKE-owner-sub-not-real" },
      oidc: { issuer: issuer.issuer, clientId: issuer.clientId, clientSecret: issuer.clientSecret }, allowLocalPrototype: true,
      audit: (event) => auditEntries.push(event),
    };
    const { app } = createGateway(gatewayOptions);
    gatewayApp = app;
    await app.listen({ host: "127.0.0.1", port: gatewayPort });

    const denied = await app.inject({ method: "GET", url: "/api/tasks", headers: { host: `127.0.0.1:${gatewayPort}`, origin: appOrigin } });
    expect(denied.statusCode).toBe(401);
    const forgedIdentity = await app.inject({ method: "GET", url: "/api/tasks", headers: { host: `127.0.0.1:${gatewayPort}`, origin: appOrigin, "x-forwarded-user": "owner@example.com", authorization: `Bearer ${credential.secret}` } });
    expect(forgedIdentity.statusCode).toBe(401);

    const login = await app.inject({ method: "GET", url: "/api/auth/login", headers: { host: `127.0.0.1:${gatewayPort}` } });
    const auth = new URL(login.headers.location!);
    const authorize = await fetch(auth, { redirect: "manual" });
    const callback = new URL(authorize.headers.get("location")!);
    const signedIn = await app.inject({ method: "GET", url: `${callback.pathname}${callback.search}`, headers: { host: `127.0.0.1:${gatewayPort}` } });
    expect(signedIn.statusCode).toBe(302);
    const cookie = String(signedIn.headers["set-cookie"]).split(";")[0]!;
    const browserHeaders = { host: `127.0.0.1:${gatewayPort}`, origin: appOrigin, cookie };
    expect((await app.inject({ method: "GET", url: "/api/tasks", headers: { ...browserHeaders, origin: "https://attacker.example" } })).statusCode).toBe(403);
    const session = await app.inject({ method: "GET", url: "/api/auth/session", headers: browserHeaders });
    expect(session.json()).toMatchObject({ mode: "gateway", csrfToken: expect.any(String) });
    const csrf = session.json().csrfToken as string;

    const create = await app.inject({ method: "POST", url: "/api/tasks", headers: { ...browserHeaders, "x-csrf-token": csrf }, payload: { goal: "complete a fake action [FAKE:APPROVAL]", repoPath: repo } });
    expect(create.statusCode).toBe(201);
    const taskId = create.json().taskId as string;
    expect((await app.inject({ method: "POST", url: `/api/tasks/${taskId}/route`, headers: { ...browserHeaders, "x-csrf-token": csrf }, payload: {} })).statusCode).toBe(200);
    const renderedFile = await app.inject({ method: "GET", url: `/api/tasks/${taskId}/files/progress.md`, headers: { host: `127.0.0.1:${gatewayPort}`, cookie, "sec-fetch-site": "same-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" } });
    expect(renderedFile.statusCode, renderedFile.body).toBe(200);
    expect(renderedFile.headers["content-type"]).toContain("text/markdown");
    const untrustedDocumentRead = await app.inject({ method: "GET", url: "/api/tasks", headers: { host: `127.0.0.1:${gatewayPort}`, cookie, "sec-fetch-site": "same-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" } });
    expect(untrustedDocumentRead.statusCode).toBe(403);
    const started = await app.inject({ method: "POST", url: `/api/tasks/${taskId}/start`, headers: { ...browserHeaders, "x-csrf-token": csrf }, payload: { assistantId: "fake-claude" } });
    expect(started.statusCode).toBe(200);
    const runId = started.json().runId as string;
    await expect.poll(() => planeDb!.prepare("SELECT 1 FROM events WHERE type = 'approval.requested' AND run_id = ?").get(runId)).toBeTruthy();
    const approvalEvent = planeDb!.prepare("SELECT payload FROM events WHERE type = 'approval.requested' AND run_id = ?").get(runId) as { payload: string };
    const requestId = (JSON.parse(approvalEvent.payload) as { requestId: string }).requestId;

    const streamUrl = `${gatewayOrigin}/api/tasks/${taskId}/events/stream`;
    const firstController = new AbortController();
    const firstStream = await fetch(streamUrl, { headers: { origin: appOrigin, cookie }, signal: firstController.signal });
    expect(firstStream.status).toBe(200);
    expect(firstStream.headers.get("content-type")).toContain("text/event-stream");
    const firstReader = firstStream.body!.getReader(); await firstReader.read(); firstController.abort();
    // Reconnecting to the same authorized task attaches to the existing event history/run.
    const reconnectController = new AbortController();
    const reconnected = await fetch(streamUrl, { headers: { origin: appOrigin, cookie }, signal: reconnectController.signal });
    expect(reconnected.status).toBe(200);
    await reconnected.body!.getReader().read(); reconnectController.abort();
    const replayedStream = await app.inject({ method: "GET", url: `/api/tasks/${taskId}/events`, headers: browserHeaders });
    expect(replayedStream.statusCode).toBe(200);
    expect(planeDb!.prepare("SELECT id FROM runs WHERE task_id = ?").all(taskId)).toHaveLength(1);

    const approved = await app.inject({ method: "POST", url: `/api/tasks/${taskId}/input`, headers: { ...browserHeaders, "x-csrf-token": csrf }, payload: { kind: "approval", requestId, approved: true } });
    expect(approved.statusCode).toBe(200);
    await expect.poll(() => planeDb!.prepare("SELECT state FROM tasks WHERE id = ?").get(taskId)).toMatchObject({ state: "COMPLETED" });

    // CLI uses its local Plane credential and reads the exact task/run written via Web.
    const cliCredential = readCredential(credentialPath(config.dir)).secrets.at(-1)!.secret;
    const readback = await planeApp.app.inject({ method: "GET", url: `/api/tasks/${taskId}`, headers: { authorization: `Bearer ${cliCredential}` } });
    expect(readback.statusCode).toBe(200);
    expect(readback.json().runs).toHaveLength(1);
    expect(readback.json().runs[0].id).toBe(runId);
    const cliClient = httpClient(planeOrigin, cliCredential, (async (input, init) => {
      const requestUrl = new URL(String(input));
      const response = await planeApp!.app.inject({ method: (init?.method ?? "GET") as "GET" | "POST", url: `${requestUrl.pathname}${requestUrl.search}`, headers: init?.headers as Record<string, string>, ...(init?.body ? { payload: String(init.body) } : {}) });
      const headers = Object.entries(response.headers).filter((entry): entry is [string, string] => typeof entry[1] === "string");
      return new Response(response.body, { status: response.statusCode, headers });
    }) as typeof fetch);
    let cliOutput = ""; let cliError = "";
    const cliExit = await runTask(["show", taskId], { connect: () => cliClient, out: (text) => { cliOutput += text; }, err: (text) => { cliError += text; } });
    expect(cliExit, cliError).toBe(0); expect(cliOutput).toContain(taskId); expect(cliOutput).toContain(runId);

    const csrfRefused = await app.inject({ method: "POST", url: `/api/tasks/${taskId}/cancel`, headers: browserHeaders, payload: {} });
    expect(csrfRefused.statusCode).toBe(403);
    const operatorRoute = await app.inject({ method: "POST", url: "/api/autopilot/start", headers: { ...browserHeaders, "x-csrf-token": csrf }, payload: {} });
    expect(operatorRoute.statusCode).toBe(404);

    issuer.loginAs = { sub: "FAKE-unpinned-user-not-real" };
    const otherLogin = await app.inject({ method: "GET", url: "/api/auth/login", headers: { host: `127.0.0.1:${gatewayPort}` } });
    const otherAuth = new URL(otherLogin.headers.location!);
    const otherAuthorize = await fetch(otherAuth, { redirect: "manual" });
    const otherCallback = new URL(otherAuthorize.headers.get("location")!);
    const rejectedOwner = await app.inject({ method: "GET", url: `${otherCallback.pathname}${otherCallback.search}`, headers: { host: `127.0.0.1:${gatewayPort}` } });
    expect(rejectedOwner.statusCode).toBe(403);
    expect(rejectedOwner.headers["set-cookie"]).toBeUndefined();
    expect(credential.capabilities).not.toContain("commands.write");
    expect(JSON.stringify(auditEntries)).not.toContain("complete a fake action");
    expect(auditEntries.some((event) => event.operation === "approval.respond")).toBe(true);

    // Disposable rollback rehearsal: stop the gateway while the fake Plane remains available,
    // then restore the same gateway config. A process restart must invalidate the old browser
    // cookie, and the existing task/run remains readable without creating a second run.
    await gatewayApp.close(); gatewayApp = undefined;
    let gatewayUnreachable = false;
    try { await fetch(`${gatewayOrigin}/api/auth/session`, { headers: browserHeaders }); } catch { gatewayUnreachable = true; }
    expect(gatewayUnreachable).toBe(true);
    const planeReadWhileGatewayStopped = await fetch(`${planeOrigin}/api/tasks/${taskId}`, { headers: { authorization: `Bearer ${credential.secret}` } });
    expect(planeReadWhileGatewayStopped.status).toBe(200);
    expect((await planeReadWhileGatewayStopped.json() as { runs: unknown[] }).runs).toHaveLength(1);

    const restored = createGateway(gatewayOptions); await restored.oidc.ready(); gatewayApp = restored.app;
    await gatewayApp.listen({ host: "127.0.0.1", port: gatewayPort });
    const oldBrowserSession = await fetch(`${gatewayOrigin}/api/auth/session`, { headers: { origin: appOrigin, cookie } });
    expect(oldBrowserSession.status).toBe(401);
    const taskAfterRollback = await fetch(`${planeOrigin}/api/tasks/${taskId}`, { headers: { authorization: `Bearer ${credential.secret}` } });
    expect(taskAfterRollback.status).toBe(200);
    expect((await taskAfterRollback.json() as { runs: unknown[] }).runs).toHaveLength(1);
  }, 15_000);
});
