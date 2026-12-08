import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { startFakeIssuer } from "@agent-plane/oidc/testing";
import { createGateway } from "../src/gateway.js";
import { loadConfig } from "../../api/src/config.js";
import { rotateNamedCredential } from "../../api/src/auth/credential-file.js";
import { openDb, type Db } from "../../api/src/db/index.js";
import { buildServer, type BuiltServer } from "../../api/src/server.js";

const APP = "http://127.0.0.1:5176";
const API = "http://127.0.0.1:4178";
const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "test", GIT_AUTHOR_EMAIL: "test@example.invalid", GIT_COMMITTER_NAME: "test", GIT_COMMITTER_EMAIL: "test@example.invalid" };

let root: string;
let planeDb: Db;
let plane: BuiltServer;
let gateway: ReturnType<typeof createGateway>["app"];
let issuer: Awaited<ReturnType<typeof startFakeIssuer>>;

test.beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "gateway-browser-"));
  const planeHome = join(root, "plane"); const repo = join(root, "repo");
  mkdirSync(planeHome); mkdirSync(repo); writeFileSync(join(repo, "README.md"), "disposable browser fixture\n");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["commit", "-q", "-m", "fixture"], { cwd: repo, env: GIT_ENV });

  const config = loadConfig({ AGENT_PLANE_HOME: planeHome });
  config.assistants = { "fake-claude": { provider: "fake" } };
  config.repoAllowlist = [repo]; config.mcp = { repos: { personal: repo } };
  config.policy.approvalMode = "prompt-on-escalation"; config.execution.harnessModes.single = true;
  planeDb = openDb(config.dbPath); plane = buildServer({ config, db: planeDb });
  plane.registry.init(); await plane.registry.syncAll();
  const planeOrigin = await plane.app.listen({ host: "127.0.0.1", port: 0 });
  const credential = rotateNamedCredential(config.dir, "gateway", 0, ["tasks.read", "events.read", "events.stream", "tasks.create", "tasks.route", "tasks.start", "approvals.respond", "tasks.cancel"]);
  issuer = await startFakeIssuer({ clientId: "FAKE-browser-client-not-real", clientSecret: "FAKE-browser-secret-not-real" });
  const configured = createGateway({
    appOrigin: APP, apiOrigin: API, upstreamOrigin: planeOrigin, upstreamToken: credential.secret, upstreamCapabilities: credential.capabilities,
    repositories: { personal: repo }, owner: { issuer: issuer.issuer, subject: "FAKE-owner-sub-not-real" },
    oidc: { issuer: issuer.issuer, clientId: issuer.clientId, clientSecret: issuer.clientSecret }, allowLocalPrototype: true,
  });
  await configured.oidc.ready(); gateway = configured.app;
  await gateway.listen({ host: "127.0.0.1", port: 4178 });
});

test.afterAll(async () => {
  if (gateway) await gateway.close();
  if (plane) await plane.app.close();
  if (planeDb?.open) planeDb.close();
  if (issuer) await issuer.close();
  if (root) rmSync(root, { recursive: true, force: true });
});

test("real Chromium OIDC, split-origin cookies, CORS, CSRF, mission deep link and credentialed SSE", async ({ page, context }) => {
  await page.goto(`${APP}/#/missions/ideas`);
  await expect(page.getByRole("button", { name: "Sign in with Google" })).toBeVisible();

  const anonymous = await page.evaluate(async (api) => {
    const response = await fetch(`${api}/api/auth/session`, { credentials: "include" });
    return { status: response.status, body: await response.json() };
  }, API);
  expect(anonymous).toEqual({ status: 401, body: { error: "unauthenticated", mode: "remote" } });

  await page.getByRole("button", { name: "Sign in with Google" }).click();
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
  expect(page.url()).toContain("#/missions/ideas");

  const cookies = await context.cookies(API);
  const sessionCookie = cookies.find((cookie) => cookie.name === "acp_gateway_session");
  expect(sessionCookie).toMatchObject({ httpOnly: true, sameSite: "Lax", domain: "127.0.0.1", secure: false });
  expect(sessionCookie?.expires).toBeGreaterThan(Date.now() / 1000);

  const session = await page.evaluate(async (api) => {
    const response = await fetch(`${api}/api/auth/session`, { credentials: "include", cache: "no-store" });
    return { status: response.status, body: await response.json() };
  }, API);
  expect(session.status).toBe(200);
  expect(session.body).toMatchObject({ mode: "gateway", csrfToken: expect.any(String) });
  const csrf = session.body.csrfToken as string;

  const csrfDenied = await page.evaluate(async ({ api, csrfToken }) => {
    const response = await fetch(`${api}/api/tasks`, { method: "POST", credentials: "include", headers: { "content-type": "application/json", "x-csrf-token": `${csrfToken}-wrong` }, body: JSON.stringify({ goal: "must be denied" }) });
    return response.status;
  }, { api: API, csrfToken: csrf });
  expect(csrfDenied).toBe(403);

  const created = await page.evaluate(async ({ api, csrfToken }) => {
    const response = await fetch(`${api}/api/tasks`, { method: "POST", credentials: "include", headers: { "content-type": "application/json", "x-csrf-token": csrfToken }, body: JSON.stringify({ goal: "browser gateway fixture", repo: "personal" }) });
    return { status: response.status, body: await response.json() };
  }, { api: API, csrfToken: csrf });
  expect(created.status).toBe(201);
  const taskId = created.body.taskId as string;
  expect(taskId).toBeTruthy();

  const blockedOperation = await page.evaluate(async ({ api, csrfToken }) => {
    const response = await fetch(`${api}/api/autopilot/start`, { method: "POST", credentials: "include", headers: { "content-type": "application/json", "x-csrf-token": csrfToken }, body: "{}" });
    return response.status;
  }, { api: API, csrfToken: csrf });
  expect(blockedOperation).toBe(404);

  // This is the deep-link format used by #381. Only route compatibility is under test here;
  // notifier package, polling, state and sinks are deliberately outside this suite.
  await page.evaluate((id) => { window.location.hash = `/missions/${encodeURIComponent(id)}`; }, taskId);
  await expect.poll(() => page.url()).toContain(`#/missions/${taskId}`);

  const stream = await page.evaluate((url) => new Promise<string>((resolve, reject) => {
    const source = new EventSource(url, { withCredentials: true });
    const timer = window.setTimeout(() => { source.close(); reject(new Error("SSE did not open")); }, 8_000);
    source.onopen = () => { window.clearTimeout(timer); source.close(); resolve("open"); };
    source.onerror = () => { window.clearTimeout(timer); source.close(); reject(new Error("credentialed SSE failed")); };
  }), `${API}/api/tasks/${taskId}/events/stream`);
  expect(stream).toBe("open");

  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("button", { name: "Sign in with Google" })).toBeVisible();
  expect((await context.cookies(API)).some((cookie) => cookie.name === "acp_gateway_session")).toBe(false);
  const signedOut = await page.evaluate(async (api) => (await fetch(`${api}/api/auth/session`, { credentials: "include" })).status, API);
  expect(signedOut).toBe(401);
});
