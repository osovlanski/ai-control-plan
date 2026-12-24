import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect as baseExpect, test, type Page } from "@playwright/test";
import { build, preview } from "vite";
import { startRemoteRig } from "../../api/test/helpers/remote-rig.js";
import { freePorts } from "../../../vitest.ports.js";
import { startPublicGateway } from "../../gateway-poc/src/public-gateway.js";
import { seedMissions, sessionId } from "../../gateway-poc/test/public-mission-fixture.js";

const expect = baseExpect.configure({ timeout: 15_000 });
const API_HOST = "api.acp-test.example";
const WEB_HOST = "app.acp-test.example";
const WEB_ROOT = fileURLToPath(new URL("../", import.meta.url));
const SESSION = "/api/auth/session";
const LIST = "/api/tasks";
const ALL = ["tasks.read", "routing.read", "verification.read"];

test.setTimeout(240_000);
test.skip(process.platform !== "linux", "Public Gateway sockets require Linux");
test.use({
  ignoreHTTPSErrors: true,
  launchOptions: {
    args: [`--host-resolver-rules=MAP ${API_HOST} 127.0.0.1, MAP ${WEB_HOST} 127.0.0.1`, "--no-proxy-server"],
    env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(https?|all)_proxy$/i.test(key))) as Record<string, string>,
  },
});

type Entry = { method: string; path: string; status: number; retryAfter?: string };
let rig: Awaited<ReturnType<typeof startRemoteRig>>;
let gateway: Awaited<ReturnType<typeof startPublicGateway>>;
let ingress: ReturnType<typeof createServer>;
let web: Awaited<ReturnType<typeof preview>>;
let root: string;
let apiOrigin: string;
let webOrigin: string;
let seeded: ReturnType<typeof seedMissions>;
let network: Entry[];
let browserRequests: string[];
let unexpected: string[];

function assertReviewed(method: string, url: URL) {
  const task = `/api/tasks/${seeded.taskId}`;
  const reads = [SESSION, LIST, "/api/workspace", task, `${task}/routing`, `/api/sessions/${sessionId(1)}/verification`];
  const posts = ["/api/auth/activity", "/api/auth/logout"];
  const path = url.pathname;
  if (method === "GET" && path === "/api/auth/callback") return;
  if (!url.search && ((method === "GET" && [...reads, "/api/auth/login"].includes(path))
    || (method === "POST" && posts.includes(path)) || (method === "OPTIONS" && posts.includes(path)))) return;
  unexpected.push(`${method} ${path}`);
}

let tls: { key: Buffer; cert: Buffer };

test.beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "acp-public-web-"));
  const [apiPort, webPort] = await freePorts(2) as [number, number];
  apiOrigin = `https://${API_HOST}:${apiPort}`;
  webOrigin = `https://${WEB_HOST}:${webPort}`;
  const key = join(root, "key.pem");
  const cert = join(root, "cert.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert,
    "-days", "1", "-subj", `/CN=${WEB_HOST}`, "-addext", `subjectAltName=DNS:${WEB_HOST},DNS:${API_HOST}`], { stdio: "ignore" });
  tls = { key: readFileSync(key), cert: readFileSync(cert) };
  const config = { root: WEB_ROOT, configFile: join(WEB_ROOT, "vite.config.ts"),
    build: { outDir: join(root, "dist"), emptyOutDir: true } };
  await build({ ...config, logLevel: "warn", define: {
    "import.meta.env.VITE_API_BASE_URL": JSON.stringify(apiOrigin),
    "import.meta.env.VITE_WEB_MODE": JSON.stringify("public-read-only"),
  } });
  web = await preview({ ...config, preview: { host: "127.0.0.1", port: webPort, strictPort: true, https: tls } });
});

test.afterAll(async () => {
  await web?.close();
  if (root) rmSync(root, { force: true, recursive: true });
});

async function start(page: Page, grants = ALL, readsPerMinutePerSession = 120) {
  network = [];
  browserRequests = [];
  unexpected = [];
  const apiPort = Number(new URL(apiOrigin).port);
  rig = await startRemoteRig({
    listen: false, publicRemote: true, publicOrigins: { canonicalOrigin: apiOrigin, webOrigin },
    publicGrants: grants, publicLimits: { readsPerMinutePerSession },
  });
  seeded = seedMissions(rig);
  await rig.built.app.listenPublicRemote!();
  const socketDir = mkdtempSync(join(root, "gateway-"));
  chmodSync(socketDir, 0o750);
  const socketPath = join(socketDir, "gateway.sock");
  const plane = rig.config.api.publicRemote!.transport;
  const nodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = "test";
  try {
    gateway = await startPublicGateway({
      socketPath, ingressGroupId: process.getgid!(), planeSocketPath: plane.socketPath, planeGroupId: plane.groupId,
      planeUserId: process.getuid!(), apiOrigin, webOrigin,
      oidcAuthorizationEndpoint: `${rig.issuer.issuer}/authorize`, oidcClientId: rig.issuer.clientId,
    });
  } finally {
    if (nodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = nodeEnv;
  }

  ingress = createServer(tls, (req, res) => {
    // Test ingress removes untrusted forwarding fields and injects the peer IP.
    const headers = { ...req.headers, connection: "close", "x-acp-ingress-client-ip": req.socket.remoteAddress! };
    for (const name of Object.keys(req.headers)) {
      if (/^(forwarded|x-forwarded-|tailscale-)/.test(name)) delete headers[name as keyof typeof headers];
    }
    const url = new URL(req.url!, apiOrigin);
    assertReviewed(req.method!, url);
    const path = url.pathname;
    const up = request({ socketPath, method: req.method, path: req.url, headers, agent: false }, fromGateway => {
      const retryAfter = fromGateway.headers["retry-after"];
      network.push({ method: req.method!, path, status: fromGateway.statusCode!,
        ...(typeof retryAfter === "string" ? { retryAfter } : {}) });
      res.writeHead(fromGateway.statusCode!, fromGateway.headers);
      fromGateway.pipe(res);
    });
    up.on("error", () => { res.writeHead(502); res.end(); });
    req.pipe(up);
  });
  await new Promise<void>(resolve => ingress.listen(apiPort, "127.0.0.1", resolve));

  page.on("request", req => {
    const url = new URL(req.url());
    if (url.origin !== apiOrigin && !url.pathname.startsWith("/api/")) return;
    browserRequests.push(`${req.method()} ${url.pathname}`);
    if (url.origin !== apiOrigin || req.postData() || req.headers().authorization || req.resourceType() === "eventsource") {
      unexpected.push(`${req.method()} ${url.pathname} (unexpected origin, payload, authorization or stream)`);
    }
    assertReviewed(req.method(), url);
  });
}

test.afterEach(async () => {
  const info = test.info();
  try {
    if (network) {
      const path = info.outputPath("reviewed-network.json");
      writeFileSync(path, JSON.stringify({ browserRequests, ingress: network, unexpected }, null, 2) + "\n");
      await info.attach("reviewed-network", { contentType: "application/json", path });
    }
    expect(unexpected ?? []).toEqual([]);
  } finally {
    if (ingress) {
      ingress.closeAllConnections();
      await new Promise<void>(resolve => ingress.close(() => resolve()));
    }
    await gateway?.close();
    await rig?.close();
  }
});

async function login(page: Page, hash = "") {
  await page.goto(`${webOrigin}/${hash}`);
  const signIn = page.getByRole("button", { name: "Sign in with Google" });
  await expect(signIn).toBeVisible();
  await signIn.click();
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
}

async function screenshot(page: Page, name: string) {
  const path = test.info().outputPath(`${name}.png`);
  await page.screenshot({ path, fullPage: true });
  await test.info().attach(name, { path, contentType: "image/png" });
}

for (const width of [1440, 390]) {
  test(`${width}px: public discovery, inspection, navigation and logout`, async ({ page, context }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await start(page);
    await page.clock.install();
    await login(page);
    const cookies = await context.cookies(apiOrigin);
    expect(cookies.find(cookie => cookie.name === "__Host-acp_remote_session"))
      .toMatchObject({ httpOnly: true, secure: true, sameSite: "Strict", path: "/", domain: API_HOST });
    const main = page.getByRole("main");
    const missions = main.getByRole("region", { name: "Mission register" });
    await expect(main.getByText("Repository aliases · example")).toBeVisible();
    await expect(missions.getByRole("link")).toHaveCount(1);
    await expect(missions.getByText(seeded.hidden)).toHaveCount(0);
    await missions.getByRole("textbox", { name: "Search missions" }).fill("unmatched");
    await expect(missions.getByText("No missions match this search.")).toBeVisible();
    await missions.getByRole("textbox", { name: "Search missions" }).fill("example");
    await screenshot(page, `public-${width}-missions`);
    await missions.getByRole("link", { name: new RegExp(seeded.taskId) }).click();
    await expect(main.getByRole("region", { name: "Mission metadata" }).getByText("CREATED", { exact: true })).toBeVisible();
    await expect(main.getByRole("region", { name: "Routing summary" }).getByText("prefer-same")).toBeVisible();
    await expect(main.getByRole("region", { name: "Verification" }).getByText("Passed")).toBeVisible();
    await expect(main.getByText(/private transcript|FAKE-credential-not-real/)).toHaveCount(0);
    await expect(main.getByRole("button", { name: /start|cancel|checkpoint|approve/i })).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    await screenshot(page, `public-${width}-detail`);

    const before = network.length;
    await page.clock.fastForward(15_000);
    expect(network).toHaveLength(before);

    await page.getByRole("button", { name: /Search/ }).click();
    const spotlight = page.getByRole("dialog", { name: "Spotlight" });
    await expect(spotlight.getByRole("option")).toHaveCount(1);
    await spotlight.getByRole("option", { name: /Missions/ }).click();
    await expect(missions.getByRole("link")).toHaveCount(1);
    await page.goto(`${webOrigin}/#/settings`);
    await expect(main.getByRole("heading", { name: "Page unavailable" })).toBeVisible();
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page.getByText("You are signed out.")).toBeVisible();
    expect((await context.cookies(apiOrigin)).some(cookie => cookie.name === "__Host-acp_remote_session")).toBe(false);
    expect(network).toContainEqual({ method: "POST", path: "/api/auth/logout", status: 204 });
    expect(network).toContainEqual({ method: "OPTIONS", path: "/api/auth/logout", status: 204 });
    await page.reload();
    await expect(page.getByRole("button", { name: "Sign in with Google" })).toBeVisible();
  });
}

test("routing-only session restores a mission link and makes only the granted read", async ({ page }) => {
  await start(page, ["routing.read"]);
  await login(page, `#/missions/${seeded.taskId}`);
  const main = page.getByRole("main");
  await expect(main.getByRole("region", { name: "Routing summary" }).getByText("Selected", { exact: true })).toBeVisible();
  await expect(main.getByRole("region", { name: "Mission metadata" })).toHaveCount(0);
  await expect(main.getByRole("region", { name: "Verification" })).toHaveCount(0);
  await main.getByRole("link", { name: "← Missions" }).click();
  await expect(main.getByText(/Mission discovery requires task access/)).toBeVisible();
  expect(network.filter(entry => entry.path.startsWith("/api/tasks") || entry.path === "/api/workspace")
    .map(entry => entry.path)).toEqual([`/api/tasks/${seeded.taskId}/routing`]);
});

test("tasks-only session hides routing and verification and clears expired evidence", async ({ page }) => {
  await start(page, ["tasks.read"]);
  await login(page, `#/missions/${seeded.taskId}`);
  const main = page.getByRole("main");
  await expect(main.getByRole("region", { name: "Mission metadata" }).getByText("example")).toBeVisible();
  await expect(main.getByRole("region", { name: "Routing summary" })).toHaveCount(0);
  await expect(main.getByRole("region", { name: "Verification" })).toHaveCount(0);
  expect(network.some(entry => /routing|verification/.test(entry.path))).toBe(false);
  rig.clock.now = new Date(rig.clock.now.getTime() + 31 * 60_000);
  await page.evaluate(() => { location.hash = "/shell"; });
  await expect(page.getByText("Your session ended. Sign in again to continue.")).toBeVisible();
  await expect(main.getByText(seeded.taskId)).toHaveCount(0);
  expect(network).toContainEqual({ method: "GET", path: LIST, status: 401 });
});

test("session deadline clears the screen without polling", async ({ page }) => {
  await start(page, ["tasks.read"]);
  await page.clock.install();
  await login(page);
  await expect(page.getByRole("region", { name: "Mission register" }).getByRole("link")).toHaveCount(1);
  const before = network.length;
  await page.clock.fastForward(31 * 60_000);
  await expect(page.getByText("Your session ended. Sign in again to continue.")).toBeVisible();
  expect(network).toHaveLength(before);
});

test("rate limit and unavailable Plane stay in public mode", async ({ page }) => {
  await start(page, ["tasks.read"], 2);
  await login(page, `#/missions/${seeded.taskId}`);
  const main = page.getByRole("main");
  await expect(main.getByRole("region", { name: "Mission metadata" }).getByText("example")).toBeVisible();
  await page.evaluate(() => { location.hash = "/shell"; });
  const register = main.getByRole("region", { name: "Mission register" });
  await expect(register.getByRole("alert")).toHaveText(/Too many requests/);
  expect(network.find(entry => entry.path === LIST && entry.status === 429)?.retryAfter).toMatch(/^\d+$/);

  await rig.built.app.close();
  await register.getByRole("button", { name: "Try again" }).click();
  await expect(register.getByRole("alert")).toHaveText(/Gateway or Plane is unavailable/);
  await page.reload();
  await expect(main.getByRole("alert")).toHaveText(/Gateway or Plane is unavailable/);
  expect(network).toContainEqual({ method: "GET", path: LIST, status: 502 });
});
