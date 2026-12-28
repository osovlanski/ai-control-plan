/**
 * B2 remote auth in a real browser (phone viewport): the private Web link behind a
 * Tailscale-Serve-like TLS proxy on loopback, the shared fake OIDC issuer, and the plane's two
 * listeners. The browser resolves the canonical tailnet name to 127.0.0.1 and accepts the rig's
 * test-only certificate; nothing leaves loopback and no provider or account is involved.
 *
 * Cases: sign-in screen before any data; owner sign-in returns to the screen the link opened;
 * a command from the UI carries CSRF; the session cookie is invisible to JavaScript; a hostile
 * page on another origin cannot command; a non-owner gets nothing; idle expiry and sign-out send
 * the app back to sign-in and the old cookie stops working.
 */
import { openHistory, openTile } from "./harness.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { mkdirSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { devices, expect, test, type Locator, type Page } from "@playwright/test";
import { credentialPath } from "../../api/src/auth/credential-file.js";
import { CANONICAL_HOST, startRemoteRig, type RemoteRig } from "../../api/test/helpers/remote-rig.js";

const iPhone = devices["iPhone 13"];
test.use({
  viewport: iPhone.viewport, deviceScaleFactor: iPhone.deviceScaleFactor, isMobile: true, hasTouch: true, userAgent: iPhone.userAgent,
  ignoreHTTPSErrors: true,
  // The tailnet name resolves to loopback, and no outbound proxy (a sandbox's https_proxy) may see it.
  launchOptions: {
    args: [`--host-resolver-rules=MAP ${CANONICAL_HOST} 127.0.0.1`, "--no-proxy-server"],
    env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(https?|all)_proxy$/i.test(k))) as Record<string, string>,
  },
});

const SHOTS = process.env.B2_SHOTS_DIR;
const shot = async (page: Page, name: string) => { if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: `${SHOTS}/${name}.png` }); } };

let rig: RemoteRig;
test.beforeEach(async () => { rig = await startRemoteRig({ approvalMode: "prompt-on-escalation", limits: { readsPerMinutePerSession: 300 }, session: { absoluteTtlSeconds: 3600, idleTtlSeconds: 600 } }); });
test.afterEach(async () => { await rig.close(); });

const localCreate = async (goal: string) => {
  const res = await fetch(`http://127.0.0.1:${rig.localPort}/api/tasks`, { method: "POST", headers: { ...rig.bearer(), "content-type": "application/json" }, body: JSON.stringify({ goal }) });
  return ((await res.json()) as { taskId: string }).taskId;
};
const tasks = () => rig.db.prepare("SELECT goal FROM tasks ORDER BY created_at").all() as Array<{ goal: string }>;

async function signIn(page: Page) {
  await expect(page.getByRole("button", { name: "Sign in with Google" })).toBeVisible();
  await page.getByRole("button", { name: "Sign in with Google" }).click();
  await expect(page.getByRole("navigation", { name: "System" })).toBeVisible();
}

/** Sign out lives in Settings: one rail tap, then the button, on desktop and phone alike. */
async function openSignOut(page: Page) {
  await page.getByRole("navigation", { name: "System" }).getByRole("link", { name: "Settings", exact: true }).click();
  const button = page.getByRole("main").getByRole("region", { name: "Account" }).getByRole("button", { name: "Sign out" });
  await expect(button).toBeVisible();
  return button;
}

test("the private link shows sign-in first, then the owner lands on the mission the link named", async ({ page }) => {
  const id = await localCreate("Phone check: remote mission");
  const apiCalls: string[] = [];
  page.on("request", (r) => { const u = new URL(r.url()); if (u.pathname.startsWith("/api/") && u.pathname !== "/api/auth/session") apiCalls.push(u.pathname); });
  await page.goto(`${rig.canonicalOrigin}/#/missions/${id}`);
  await expect(page.getByRole("button", { name: "Sign in with Google" })).toBeVisible();
  await expect(page.getByText("This private link needs the owner's sign-in.")).toBeVisible();
  await expect(page.getByText("Phone check: remote mission")).toHaveCount(0);
  expect(apiCalls).toEqual([]); // nothing but the session probe before sign-in
  await shot(page, "1-signin");
  await signIn(page);
  await expect(page).toHaveURL(new RegExp(`#/missions/${id}$`));
  await expect(page.getByText("Phone check: remote mission").first()).toBeVisible();
  await shot(page, "2-mission-after-signin");
  // The session cookie is HttpOnly: the page cannot read it; nor is any credential in storage or the URL.
  expect(await page.evaluate(() => document.cookie)).not.toContain("acp_remote_session");
  expect(await page.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }))).not.toMatch(/csrf|session/i);
  const cookie = (await page.context().cookies()).find((c) => c.name === "__Host-acp_remote_session")!;
  expect(cookie).toMatchObject({ httpOnly: true, secure: true, sameSite: "Strict", path: "/", domain: CANONICAL_HOST });
});

test("a command from the UI carries the CSRF token, and a preview leaves no mission", async ({ page }) => {
  await page.goto(`${rig.canonicalOrigin}/#/shell`);
  await signIn(page);
  const posts: Array<{ url: string; csrf: string | undefined }> = [];
  page.on("request", (r) => { if (r.method() === "POST" && /^\/api\/tasks(\/preview)?$/.test(new URL(r.url()).pathname)) posts.push({ url: r.url(), csrf: r.headers()["x-csrf-token"] }); });
  await page.getByRole("form", { name: "Command" }).getByRole("textbox").fill("Created from the phone over the private link");
  await page.getByRole("form", { name: "Command" }).getByRole("button", { name: "Preview routing", exact: true }).click();
  await expect(page.getByRole("region", { name: "Routing recommendation" })).toBeVisible();
  expect(posts.map(p => new URL(p.url).pathname)).toEqual(["/api/tasks/preview"]);
  expect(posts[0]!.csrf).toMatch(/^[A-Za-z0-9_-]{40,}$/);
  expect(tasks().filter((t) => t.goal === "Created from the phone over the private link")).toEqual([]);
  await shot(page, "3-command-from-phone");
});

test("a hostile page on another origin cannot read or command with the owner's browser", async ({ page }) => {
  await page.goto(`${rig.canonicalOrigin}/`);
  await signIn(page);
  const before = tasks().length;
  const evil: Server = createServer((_req, res) => {
    res.setHeader("content-type", "text/html");
    res.end(`<!doctype html><form id=f method=POST action="${rig.canonicalOrigin}/api/tasks" enctype="text/plain"><input name='{"goal":"evil form","x":"' value='"}'></form>
<script>
window.results = {};
fetch("${rig.canonicalOrigin}/api/tasks", { credentials: "include" }).then(r => r.status, e => "blocked").then(v => window.results.read = v);
fetch("${rig.canonicalOrigin}/api/tasks", { method: "POST", credentials: "include", mode: "no-cors", headers: { "content-type": "text/plain" }, body: JSON.stringify({ goal: "evil fetch" }) }).then(() => window.results.write = "sent", () => window.results.write = "blocked");
</script>`);
  });
  await new Promise<void>((r) => evil.listen(0, "127.0.0.1", () => r()));
  const evilOrigin = `http://127.0.0.1:${(evil.address() as AddressInfo).port}`;
  try {
    const attacker = await page.context().newPage();
    await attacker.goto(evilOrigin);
    await attacker.waitForFunction(() => (window as unknown as { results: { read?: unknown; write?: unknown } }).results.write !== undefined && (window as unknown as { results: { read?: unknown } }).results.read !== undefined);
    // The read is blocked by the browser (no CORS) and the server refused it anyway; the no-cors write had no effect.
    expect(await attacker.evaluate(() => (window as unknown as { results: { read: unknown } }).results.read)).toBe("blocked");
    await attacker.evaluate(() => (document.getElementById("f") as HTMLFormElement).submit());
    await attacker.waitForLoadState();
    expect(tasks().length).toBe(before);
    expect(tasks().map((t) => t.goal)).not.toContain("evil fetch");
  } finally { evil.closeAllConnections(); evil.close(); }
});

test("a non-owner account is refused and gets no session", async ({ page }) => {
  rig.issuer.loginAs = { sub: "FAKE-intruder-sub-not-real", email: "FAKE-owner@example-not-real" };
  await page.goto(`${rig.canonicalOrigin}/`);
  await page.getByRole("button", { name: "Sign in with Google" }).click();
  await expect(page.getByRole("heading", { name: "Not allowed" })).toBeVisible();
  expect((await page.context().cookies()).find((c) => c.name === "__Host-acp_remote_session")).toBeUndefined();
  await shot(page, "4-not-owner");
});

test("idle expiry and sign-out send the app back to sign-in; the old cookie stops working", async ({ page }) => {
  await page.goto(`${rig.canonicalOrigin}/`);
  await signIn(page);
  const first = (await page.context().cookies()).find((c) => c.name === "__Host-acp_remote_session")!;
  rig.clock.now = new Date(rig.clock.now.getTime() + 601_000);
  await page.reload();
  await expect(page.getByRole("button", { name: "Sign in with Google" })).toBeVisible();
  await signIn(page);
  await shot(page, "5-signed-in-overview");
  // Sign out never floats over the content: it is not on the home screen at all, and sits in normal
  // flow on the Settings page, so it cannot cover a mission or runtime action.
  await expect(page.getByRole("button", { name: "Sign out" })).toHaveCount(0);
  const signOut = await openSignOut(page);
  expect(await signOut.evaluate((el) => getComputedStyle(el).position)).toBe("static");
  expect(await signOut.evaluate((el) => el.closest(".settings-page") !== null)).toBe(true);
  await signOut.click();
  await expect(page.getByText("You are signed out.")).toBeVisible();
  await shot(page, "6-signed-out");
  const second = rig.db.prepare("SELECT revoked_reason FROM remote_sessions ORDER BY issued_at").all() as Array<{ revoked_reason: string | null }>;
  expect(second.map((r) => r.revoked_reason)).toEqual([null, "logout"]); // the first expired (not revoked), the second logged out
  // Both handles are dead now, whatever the browser still holds.
  const probe = await page.evaluate(async () => (await fetch("/api/tasks", { credentials: "include" })).status);
  expect(probe).toBe(401);
  void first;
});

test.describe("desktop rail", () => {
  test.use({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, isMobile: false, hasTouch: false, userAgent: undefined });
  test("Sign out sits in Settings, one rail tap away, and signs out", async ({ page }) => {
    await page.goto(`${rig.canonicalOrigin}/`);
    await signIn(page);
    await expect(page.getByRole("navigation", { name: "System" }).getByRole("button", { name: "Sign out" })).toHaveCount(0);
    const signOut = await openSignOut(page);
    const box = (await signOut.boundingBox())!;
    const main = (await page.getByRole("main").boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(main.x);
    expect(box.x + box.width).toBeLessThanOrEqual(main.x + main.width);
    expect(await signOut.evaluate((el) => getComputedStyle(el).position)).toBe("static");
    await expect(page.locator(".os-rail-foot")).toContainText("Private link");
    await expect(page.locator(".os-rail-foot")).not.toContainText("Local workspace");
    // The account menu in the rail offers Sign out too (remote mode only); Settings keeps its own.
    await page.locator(".os-rail-foot").getByRole("button", { name: /^Account: .*, Private link$/ }).click();
    await expect(page.getByRole("menu", { name: "Account" }).getByRole("menuitem", { name: "Sign out" })).toBeVisible();
    await page.keyboard.press("Escape");
    await signOut.click();
    await expect(page.getByText("You are signed out.")).toBeVisible();
  });
});

/** Mission details from the chat: the bar's link, or on a phone, where the bar has no room, the one under "All details". */
async function openDetails(workspace: Locator) {
  const steps = workspace.getByRole("button", { name: /(Show|Hide) steps/ });
  await expect(steps).toBeVisible();
  const link = workspace.getByRole("link", { name: "Open all" });
  if (await link.isVisible()) return link.click();
  // The page keeps the choice to show the steps, so a second mission may open with them shown.
  if (await steps.getAttribute("aria-expanded") !== "true") await steps.click();
  await workspace.getByRole("button", { name: "All details", exact: true }).click();
  await workspace.page().getByRole("complementary", { name: "How it got here" }).getByRole("link", { name: "Open all" }).click();
}

for (const layout of ["desktop", "phone"] as const) test.describe(layout, () => {
  if (layout === "desktop") test.use({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, isMobile: false, hasTouch: false, userAgent: undefined });

  test("runs a mission over the private link and recovers after losing the stream", async ({ page, context }) => {
    await rig.built.registry.syncAll();
    const writePaths: string[] = [];
    const throttledReads: string[] = [];
    page.on("request", req => {
      const path = new URL(req.url()).pathname;
      if (req.method() === "POST" && (path === "/api/tasks" || path.endsWith("/start"))) writePaths.push(path);
    });
    page.on("response", res => {
      if (res.status() === 429 && res.request().method() === "GET") throttledReads.push(new URL(res.url()).pathname);
    });
    const existingGoal = "Inspect an existing mission";
    const existingId = await localCreate(existingGoal);
    await page.goto(rig.canonicalOrigin);
    // Retrieve the response headers only, so a wrongly authorized SSE stream cannot hang this check.
    const denied = await page.evaluate(async (id) => {
      const checks = [`/api/tasks/${id}`, `/api/tasks/${id}/events/stream`];
      return Promise.all(checks.map(async (path) => {
        const response = await fetch(path);
        await response.body?.cancel();
        return response.status;
      }));
    }, existingId);
    expect(denied).toEqual([401, 401]);

    await signIn(page);
    await page.getByRole("navigation", { name: "System" }).getByRole("link", { name: "Missions", exact: true }).click();
    await openHistory(page);
    const history = page.getByRole("navigation", { name: "Mission history" });
    await history.getByRole("link", { name: new RegExp(existingGoal) }).click();
    const workspace = page.getByRole("region", { name: "Mission workspace" });
    await openDetails(workspace);
    const detail = page.locator(".task-detail");
    await expect(detail.locator(".task-detail-id")).toHaveText(existingId);
    await expect(detail.getByRole("heading", { name: existingGoal, exact: true })).toBeVisible();

    await page.getByRole("navigation", { name: "System" }).getByRole("link", { name: "Missions", exact: true }).click();
    const goal = "Check private Web progress [FAKE:APPROVAL]";
    const composer = workspace.getByRole("form", { name: "Command" });
    await composer.getByRole("textbox", { name: "What should Agentic OS do?" }).fill(goal);
    await composer.getByRole("button", { name: "Preview routing" }).click();
    const recommendation = workspace.getByRole("region", { name: "Routing recommendation" });
    await expect(recommendation.getByRole("heading", { name: /^Ready to send to Claude/ })).toBeVisible();
    const stored = () => rig.db.prepare("SELECT id FROM tasks WHERE goal = ?").get(goal) as { id: string } | undefined;
    expect(stored()).toBeUndefined();
    await recommendation.getByRole("button", { name: "Run recommended", exact: true }).click();
    await expect.poll(stored).toBeDefined();
    const mission = stored()!;
    const runs = () => rig.db.prepare("SELECT id FROM runs WHERE task_id = ?").all(mission.id);

    const isStream = (response: { url(): string; status(): number }) =>
      new URL(response.url()).pathname === `/api/tasks/${mission.id}/events/stream` && response.status() === 200;
    await Promise.all([
      page.waitForResponse(isStream),
      openDetails(workspace),
    ]);
    const approval = detail.getByRole("group", { name: "Approval requested" });
    await openTile(page, "Time", /^Everything it did/);
    await expect(detail.locator("[data-event-key]").filter({ hasText: "Planning the change" })).toBeVisible();
    await expect(approval).toBeVisible();
    const firstRun = runs();
    expect(firstRun).toHaveLength(1);

    await context.setOffline(true);
    rig.disconnectClients();
    expect(await page.evaluate(() => navigator.onLine)).toBe(false);
    const reopened = page.waitForResponse(isStream);
    const historyReloaded = page.waitForResponse(response =>
      new URL(response.url()).pathname === `/api/tasks/${mission.id}/events` && response.ok());
    await context.setOffline(false);
    await Promise.all([reopened, historyReloaded]);
    await expect(approval).toBeVisible();
    await expect(detail.locator("[data-event-key]").filter({ hasText: "Planning the change" })).toBeVisible();
    expect(runs()).toEqual(firstRun);

    await approval.getByRole("button", { name: "Approve", exact: true }).click();
    await expect(approval).toHaveCount(0);
    await expect(detail.getByText("COMPLETED", { exact: true }).first()).toBeVisible();
    await expect(detail.getByText("Done — change applied and tests pass", { exact: true }).first()).toBeVisible();
    expect(runs()).toEqual(firstRun);
    expect(tasks().filter(task => task.goal === goal)).toHaveLength(1);
    expect(writePaths).toEqual(["/api/tasks", `/api/tasks/${mission.id}/start`]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    const cli = fileURLToPath(new URL("../../cli/bin/aos.mjs", import.meta.url));
    const { stdout } = await promisify(execFile)(process.execPath, [cli, "task", "show", mission.id, "--json"], {
      env: { ...process.env, AOS_API_URL: `http://127.0.0.1:${rig.localPort}`, AOS_CREDENTIAL_FILE: credentialPath(rig.config.dir) },
    });
    expect(stdout).toContain(mission.id);
    expect(stdout).toContain("COMPLETED");
    expect(throttledReads).toEqual([]);
  });
});
