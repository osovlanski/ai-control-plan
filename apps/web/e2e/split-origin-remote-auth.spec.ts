/**
 * Split-origin remote auth in Chromium: Vite Web and the Plane API use distinct HTTPS sibling
 * origins on loopback. Fake OIDC, temporary Plane DB and fake provider; no network or credentials.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:net";
import { expect, test } from "@playwright/test";
import { createServer as createViteServer, type ViteDevServer } from "vite";
import { CANONICAL_HOST, startRemoteRig, type RemoteRig } from "../../api/test/helpers/remote-rig.js";

const WEB_HOST = "app.fake-tailnet.ts.net";
const WEB_ROOT = fileURLToPath(new URL("../", import.meta.url));
test.use({
  ignoreHTTPSErrors: true,
  launchOptions: {
    args: [`--host-resolver-rules=MAP ${CANONICAL_HOST} 127.0.0.1, MAP ${WEB_HOST} 127.0.0.1`, "--no-proxy-server"],
    env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(https?|all)_proxy$/i.test(key))) as Record<string, string>,
    ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
  },
});

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

let rig: RemoteRig | undefined;
let vite: ViteDevServer | undefined;
let tlsDir: string | undefined;
let previousApiOrigin: string | undefined;
test.afterEach(async () => {
  await vite?.close(); vite = undefined;
  await rig?.close(); rig = undefined;
  if (tlsDir) rmSync(tlsDir, { recursive: true, force: true });
  tlsDir = undefined;
  if (previousApiOrigin === undefined) delete process.env.VITE_API_BASE_URL;
  else process.env.VITE_API_BASE_URL = previousApiOrigin;
  previousApiOrigin = undefined;
});

test("Vercel-style sibling origin signs in, sends CSRF and opens authenticated SSE", async ({ page, context }) => {
  const webPort = await freePort();
  const webOrigin = `https://${WEB_HOST}:${webPort}`;
  rig = await startRemoteRig({ webOrigin, approvalMode: "prompt-on-escalation" });
  tlsDir = mkdtempSync(join(tmpdir(), "acp-split-web-tls-"));
  const key = join(tlsDir, "key.pem"); const cert = join(tlsDir, "cert.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert,
    "-days", "1", "-subj", `/CN=${WEB_HOST}`, "-addext", `subjectAltName=DNS:${WEB_HOST}`], { stdio: "ignore" });

  previousApiOrigin = process.env.VITE_API_BASE_URL;
  process.env.VITE_API_BASE_URL = rig.canonicalOrigin;
  vite = await createViteServer({
    root: WEB_ROOT,
    configFile: join(WEB_ROOT, "vite.config.ts"),
    mode: "test",
    server: {
      host: "127.0.0.1", port: webPort, strictPort: true, https: { key: readFileSync(key), cert: readFileSync(cert) },
      allowedHosts: [WEB_HOST], hmr: false,
    },
  });
  await vite.listen();

  await page.goto(`${webOrigin}/#/shell`);
  await expect(page.getByRole("button", { name: "Sign in with Google" })).toBeVisible();
  await page.getByRole("button", { name: "Sign in with Google" }).click();
  // Signed in: the workspace frame renders (Sign out itself now lives on the Settings page).
  await expect(page.getByRole("navigation", { name: "System" })).toBeVisible();

  const browserCookie = (await context.cookies(rig.canonicalOrigin)).find((cookie) => cookie.name === "__Host-acp_remote_session");
  expect(browserCookie).toMatchObject({ httpOnly: true, secure: true, sameSite: "Strict", path: "/", domain: CANONICAL_HOST });
  expect(await page.evaluate(() => document.cookie)).not.toContain("acp_remote_session");

  const auth = await page.evaluate(async (apiOrigin) => {
    const session = await fetch(`${apiOrigin}/api/auth/session`, { credentials: "include", cache: "no-store" });
    const body = await session.json() as { csrfToken?: string };
    return { status: session.status, csrf: body.csrfToken ?? "" };
  }, rig.canonicalOrigin);
  expect(auth.status).toBe(200);
  expect(auth.csrf).toMatch(/^[A-Za-z0-9_-]{40,}$/);

  const rejected = await page.evaluate(async (apiOrigin) => {
    const response = await fetch(`${apiOrigin}/api/tasks`, {
      method: "POST", credentials: "include", headers: { "content-type": "application/json", "x-csrf-token": "FAKE-wrong-csrf-not-real" },
      body: JSON.stringify({ goal: "must be refused" }),
    });
    return response.status;
  }, rig.canonicalOrigin);
  expect(rejected).toBe(403);

  const create = await page.evaluate(async ({ apiOrigin, csrf }) => {
    const response = await fetch(`${apiOrigin}/api/tasks`, {
      method: "POST", credentials: "include", headers: { "content-type": "application/json", "x-csrf-token": csrf },
      body: JSON.stringify({ goal: "split-origin browser [FAKE:APPROVAL]" }),
    });
    return { status: response.status, body: await response.json() as { taskId?: string } };
  }, { apiOrigin: rig.canonicalOrigin, csrf: auth.csrf });
  expect(create.status).toBe(201);
  expect(create.body.taskId).toBeTruthy();

  const firstEvent = await page.evaluate(async ({ apiOrigin, taskId }) => new Promise<unknown>((resolve, reject) => {
    const source = new EventSource(`${apiOrigin}/api/tasks/${taskId}/events/stream`, { withCredentials: true });
    const timeout = window.setTimeout(() => { source.close(); reject(new Error("SSE did not deliver an authenticated first event")); }, 5000);
    source.onmessage = (event) => { window.clearTimeout(timeout); source.close(); resolve(JSON.parse(event.data)); };
    source.onerror = () => { window.clearTimeout(timeout); source.close(); reject(new Error("SSE CORS/authentication failed")); };
  }), { apiOrigin: rig.canonicalOrigin, taskId: create.body.taskId! });
  expect(firstEvent).toMatchObject({ kind: "state" });
});
