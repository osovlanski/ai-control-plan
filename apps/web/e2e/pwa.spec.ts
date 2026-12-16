/**
 * Installable app (PWA): manifest + service worker on the real built app served by the plane.
 *
 * - Chromium reports the app installable (no installability errors) with the expected manifest.
 * - Once the worker controls the page, nothing under /api (board reads, the SSE stream) is answered
 *   by it, while hashed build assets are.
 * - With the plane unreachable a page load shows "Can't reach Agentic OS" and no plane data; Retry
 *   brings the live app back.
 * - A different deployed build stamp shows "New version · Reload" and never reloads by itself.
 * - On the private link (remote rig, fake OIDC issuer) the owner signs out and signs in again
 *   while the worker controls the page; login and callback never pass through it.
 */
import { mkdirSync } from "node:fs";
import { expect, test, type BrowserContext, type Page, type Response } from "@playwright/test";
import { A, boot, openMissions, type Harness } from "./harness.js";
import { CANONICAL_HOST, startRemoteRig, type RemoteRig } from "../../api/test/helpers/remote-rig.js";

// One browser setup for the file (launch options cannot vary per group). The private-link rig's
// tailnet name resolves to loopback, its certificate is test-only (the worker script is fetched over
// that TLS too), and no outbound proxy may see either listener.
test.use({
  viewport: { width: 1440, height: 900 },
  ignoreHTTPSErrors: true,
  launchOptions: {
    args: [`--host-resolver-rules=MAP ${CANONICAL_HOST} 127.0.0.1`, "--no-proxy-server", "--ignore-certificate-errors"],
    env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(https?|all)_proxy$/i.test(k))) as Record<string, string>,
  },
});

const MISSIONS_HEADING = "What are we working on?";
const SHOTS = process.env.PWA_SHOTS_DIR;
const shot = async (page: Page, name: string) => { if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: `${SHOTS}/${name}.png` }); } };

async function workerControls(page: Page) {
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
  if (!(await page.evaluate(() => navigator.serviceWorker.controller !== null))) await page.reload();
  await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller?.scriptURL ?? null)).toMatch(/\/sw\.js$/);
}

test.describe("local plane", () => {
  let h: Harness;
  test.beforeEach(async () => { h = await boot(4331, "pwa", { [A]: { provider: "fake" } }); });
  test.afterEach(async () => { await h.close(); });

  test("the app is installable: manifest, icons and an active service worker", async ({ context }) => {
    const page = await h.openApp(context);
    await openMissions(page);
    await expect(page.getByRole("main").getByRole("heading", { name: MISSIONS_HEADING, level: 1 })).toBeVisible();
    await workerControls(page);
    const cdp = await context.newCDPSession(page);
    const manifest = await cdp.send("Page.getAppManifest") as { url: string; errors: unknown[]; data?: string };
    expect(manifest.url).toBe(`${h.origin}/manifest.webmanifest`);
    expect(manifest.errors).toEqual([]);
    const data = JSON.parse(manifest.data!) as { name: string; display: string; start_url: string; scope: string; icons: Array<{ src: string; sizes: string; purpose: string }> };
    expect(data).toMatchObject({ name: "Agentic OS", display: "standalone", start_url: "./", scope: "./" });
    expect(data.icons.map((i) => `${i.sizes} ${i.purpose}`)).toEqual(expect.arrayContaining(["192x192 any", "512x512 any", "512x512 maskable"]));
    for (const icon of data.icons) expect((await page.request.get(new URL(icon.src, manifest.url).href)).status(), icon.src).toBe(200);
    expect((await page.request.get(`${h.origin}/icons/apple-touch-icon-180.png`)).status()).toBe(200);
    const installability = await cdp.send("Page.getInstallabilityErrors") as { installabilityErrors: Array<{ errorId: string }> };
    expect(installability.installabilityErrors).toEqual([]);
    await expect(page.locator('link[rel="apple-touch-icon"]')).toHaveAttribute("href", "/icons/apple-touch-icon-180.png");
    await expect(page.locator('meta[name="apple-mobile-web-app-title"]')).toHaveAttribute("content", "Agentic OS");
  });

  test("the worker never answers /api reads or the event stream, and serves hashed assets", async ({ context }) => {
    const page = await h.openApp(context);
    await openMissions(page);
    await workerControls(page);
    const seen: Response[] = [];
    page.on("response", (r) => seen.push(r));
    const taskId = await page.evaluate(async () => {
      const res = await fetch("/api/tasks", { method: "POST", credentials: "include", headers: { "content-type": "application/json" }, body: JSON.stringify({ goal: "PWA cache bypass check" }) });
      return ((await res.json()) as { taskId: string }).taskId;
    });
    await page.reload();
    await expect(page.getByRole("main").getByRole("heading", { name: MISSIONS_HEADING, level: 1 })).toBeVisible();
    // Open the run's live event stream the way the task view does.
    await page.evaluate((id) => new Promise<void>((resolve) => {
      const es = new EventSource(`/api/tasks/${encodeURIComponent(id)}/events/stream`, { withCredentials: true });
      es.onopen = () => { es.close(); resolve(); };
      setTimeout(() => { es.close(); resolve(); }, 5000);
    }), taskId);
    await expect.poll(() => seen.filter((r) => new URL(r.url()).pathname === "/api/tasks").length).toBeGreaterThan(0);
    const api = seen.filter((r) => new URL(r.url()).pathname.startsWith("/api/"));
    expect(api.some((r) => new URL(r.url()).pathname.endsWith("/events/stream"))).toBe(true);
    expect(api.filter((r) => r.fromServiceWorker()).map((r) => r.url())).toEqual([]);
    const assets = seen.filter((r) => new URL(r.url()).pathname.startsWith("/assets/"));
    expect(assets.length).toBeGreaterThan(0);
    expect(assets.every((r) => r.fromServiceWorker())).toBe(true);
    // Nothing from the plane is in any cache: only the shell, icons and the offline page.
    const cached = await page.evaluate(async () => {
      const out: string[] = [];
      for (const name of await caches.keys()) for (const req of await (await caches.open(name)).keys()) out.push(new URL(req.url).pathname);
      return out;
    });
    expect(cached.filter((p) => !/^\/(assets\/|icons\/|offline\.html$|manifest\.webmanifest$)/.test(p))).toEqual([]);
    expect(cached).toContain("/offline.html");
  });

  test("with the plane unreachable a page load says so, shows no data, and Retry recovers", async ({ context }) => {
    const page = await h.openApp(context);
    await openMissions(page);
    await page.evaluate(async () => {
      await fetch("/api/tasks", { method: "POST", credentials: "include", headers: { "content-type": "application/json" }, body: JSON.stringify({ goal: "Offline screen must not show me" }) });
    });
    await workerControls(page);
    await expect(page.getByText("Offline screen must not show me").first()).toBeVisible();
    await context.setOffline(true);
    await page.reload();
    await expect(page.getByRole("heading", { name: "Can't reach Agentic OS", level: 1 })).toBeVisible();
    await expect(page.getByText("Offline screen must not show me")).toHaveCount(0);
    await shot(page, "offline");
    await context.setOffline(false);
    await page.getByRole("button", { name: "Retry" }).click();
    await expect(page.getByRole("main").getByRole("heading", { name: MISSIONS_HEADING, level: 1 })).toBeVisible();
    await expect(page.getByText("Offline screen must not show me").first()).toBeVisible();
  });

  test("a new deployed build shows 'New version · Reload' and does not reload by itself", async ({ context }) => {
    const page = await h.openApp(context);
    await openMissions(page);
    await workerControls(page);
    await expect(page.getByRole("main").getByRole("heading", { name: MISSIONS_HEADING, level: 1 })).toBeVisible();
    // The shipped stamp matches the page: no banner.
    const stamp = await page.locator('meta[name="agent-plane-build"]').getAttribute("content");
    expect(stamp).toMatch(/^[0-9a-f]{40}$/);
    await page.waitForTimeout(500);
    await expect(page.locator("#aos-update-banner")).toHaveCount(0);
    await page.route("**/build.json", (route) => route.fulfill({ json: { schema: "agent-plane-build/v1", commit: "f".repeat(40), dirty: false, builtAt: "2026-12-16T00:00:00.000Z" } }));
    await page.evaluate(() => { (window as unknown as { aosMarker: number }).aosMarker = 1; });
    // Tab shown again (the phone app returns to the foreground): the check runs.
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    const banner = page.getByRole("status").filter({ hasText: "New version" });
    await expect(banner).toBeVisible();
    await expect(banner).toHaveText("New version·Reload");
    await shot(page, "new-version");
    await page.waitForTimeout(1500);
    expect(await page.evaluate(() => (window as unknown as { aosMarker?: number }).aosMarker)).toBe(1); // no auto reload
    await page.unroute("**/build.json");
    await banner.getByRole("button", { name: "Reload" }).click();
    await expect.poll(() => page.evaluate(() => (window as unknown as { aosMarker?: number }).aosMarker ?? null)).toBeNull();
    await expect(page.getByRole("main").getByRole("heading", { name: MISSIONS_HEADING, level: 1 })).toBeVisible();
    await expect(page.locator("#aos-update-banner")).toHaveCount(0);
  });
});

test.describe("private link", () => {
  let rig: RemoteRig;
  test.beforeEach(async () => { rig = await startRemoteRig({ approvalMode: "prompt-on-escalation" }); });
  test.afterEach(async () => { await rig.close(); });

  const signIn = async (page: Page) => {
    await page.getByRole("button", { name: "Sign in with Google" }).click();
    await expect(page.getByRole("navigation", { name: "System" })).toBeVisible();
  };

  test("Google sign-out and sign-in again work while the worker controls the page", async ({ context }: { context: BrowserContext }) => {
    const page = await context.newPage();
    const viaWorker: string[] = [];
    page.on("response", (r) => { if (new URL(r.url()).pathname.startsWith("/api/") && r.fromServiceWorker()) viaWorker.push(r.url()); });
    const auth: string[] = [];
    page.on("request", (r) => { const p = new URL(r.url()).pathname; if (p === "/api/auth/login" || p === "/api/auth/callback") auth.push(p); });
    await page.goto(`${rig.canonicalOrigin}/`);
    await signIn(page);
    await workerControls(page);
    await expect(page.getByRole("navigation", { name: "System" })).toBeVisible();
    await page.getByRole("navigation", { name: "System" }).getByRole("link", { name: "Settings", exact: true }).click();
    await page.getByRole("main").getByRole("region", { name: "Account" }).getByRole("button", { name: "Sign out" }).click();
    await expect(page.getByText("You are signed out.")).toBeVisible();
    expect(await page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);
    await signIn(page);
    expect(await page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);
    const sessions = rig.db.prepare("SELECT revoked_reason FROM remote_sessions ORDER BY issued_at").all() as Array<{ revoked_reason: string | null }>;
    expect(sessions.map((s) => s.revoked_reason)).toEqual(["logout", null]);
    // Each sign-in made exactly one login and one callback request: none replayed, none from a cache.
    expect(auth).toEqual(["/api/auth/login", "/api/auth/callback", "/api/auth/login", "/api/auth/callback"]);
    expect(viaWorker).toEqual([]);
  });
});
