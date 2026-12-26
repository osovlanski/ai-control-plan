/**
 * Polling budget on the private Web link. The plane's remote listener allows
 * `readsPerMinutePerSession` reads (default 120) and answers 429 past it. Before this spec, every
 * `useBoard()` caller (the top-bar badge, Missions, Overview, Processes, Spotlight) ran its own
 * 4 s loop of /api/tasks + /api/assistants + /api/cooldowns, so ordinary navigation hit 429 within
 * a minute and a freshly mounted view had no last-good data to show.
 *
 * This drives the real remote rig at the DEFAULT limit: owner sign-in, then a walk over Missions,
 * Overview Orbit, Processes, Orbit with both panels open and back, for longer than one rate window. It asserts no read is
 * refused, the board reads stay inside one shared cycle, the missions list stays populated, and a
 * hidden tab stops polling. Loopback only; no provider or account is involved.
 */
import { openHistory } from "./harness.js";
import { expect, test, type Page } from "@playwright/test";
import { CANONICAL_HOST, startRemoteRig, type RemoteRig } from "../../api/test/helpers/remote-rig.js";

test.use({
  viewport: { width: 1440, height: 900 },
  ignoreHTTPSErrors: true,
  launchOptions: {
    args: [`--host-resolver-rules=MAP ${CANONICAL_HOST} 127.0.0.1`, "--no-proxy-server"],
    env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(https?|all)_proxy$/i.test(k))) as Record<string, string>,
  },
});

const BOARD = new Set(["/api/tasks", "/api/assistants", "/api/cooldowns"]);
const MISSIONS = 60;

let rig: RemoteRig;
test.beforeEach(async () => { rig = await startRemoteRig({ approvalMode: "prompt-on-escalation" }); });
test.afterEach(async () => { await rig.close(); });

async function seed(n: number) {
  for (let i = 0; i < n; i++) {
    await fetch(`http://127.0.0.1:${rig.localPort}/api/tasks`, {
      method: "POST", headers: { ...rig.bearer(), "content-type": "application/json" },
      body: JSON.stringify({ goal: `Budget mission ${String(i).padStart(3, "0")}` }),
    });
  }
}

function recorder(page: Page) {
  const reads: Array<{ path: string; at: number }> = [];
  const refused: string[] = [];
  page.on("request", r => {
    const u = new URL(r.url());
    if (r.method() === "GET" && u.pathname.startsWith("/api/") && u.pathname !== "/api/auth/session") reads.push({ path: u.pathname, at: Date.now() });
  });
  page.on("response", r => { if (r.status() === 429) refused.push(new URL(r.url()).pathname); });
  return { reads, refused, since: (t: number) => reads.filter(r => r.at >= t) };
}

async function signIn(page: Page) {
  await page.goto(`${rig.canonicalOrigin}/`);
  await page.getByRole("button", { name: "Sign in with Google" }).click();
  await expect(page.getByRole("navigation", { name: "System" })).toBeVisible();
}

const historyRows = (page: Page) => page.getByRole("main").getByText(/^Budget mission \d{3}$/);

async function overview(page: Page, view: "Orbit" | "Processes") {
  await page.evaluate(() => { window.location.hash = "#/overview"; });
  const button = page.getByRole("group", { name: "Overview view" }).getByRole("button", { name: view, exact: true });
  await button.click();
  await expect(button).toHaveAttribute("aria-pressed", "true");
}

test("navigation across Missions and the Overview views stays inside the default read budget", async ({ page }) => {
  test.setTimeout(240_000);
  await seed(MISSIONS);
  const rec = recorder(page);
  await signIn(page);
  await openHistory(page);
  await expect(historyRows(page).first()).toBeVisible();
  const start = Date.now();

  // About 75 s of ordinary use: more than one fixed one-minute window.
  for (let round = 0; round < 3; round++) {
    await page.evaluate(() => { window.location.hash = "#/shell"; });
    await expect.soft(historyRows(page).first()).toBeVisible({ timeout: 1000 });
    await page.waitForTimeout(5000);
    await overview(page, "Orbit");
    await page.waitForTimeout(5000);
    await overview(page, "Processes");
    await page.waitForTimeout(5000);
    // Orbit again, with the full list and the evidence open under it: the most the view ever reads.
    await overview(page, "Orbit");
    for (const name of [/^All missions/, "Details"]) {
      const toggle = page.locator(".orbit-tools").getByRole("button", { name });
      if (await toggle.getAttribute("aria-expanded") !== "true") await toggle.click();
    }
    await page.waitForTimeout(5000);
    await page.evaluate(() => { window.location.hash = "#/shell"; });
    // A remount reads the shared last-good board at once: the list is never empty after a navigation.
    await expect.soft(historyRows(page).first(), "the list is populated right after a navigation").toBeVisible({ timeout: 1000 });
    await page.waitForTimeout(5000);
  }
  const elapsedMin = (Date.now() - start) / 60_000;
  const reads = rec.since(start);
  const byPath = new Map<string, number>();
  for (const r of reads) byPath.set(r.path, (byPath.get(r.path) ?? 0) + 1);
  const perMinute = reads.length / elapsedMin;
  const boardTasksPerMinute = (byPath.get("/api/tasks") ?? 0) / elapsedMin;
  test.info().annotations.push({ type: "reads", description: JSON.stringify({ elapsedMin: +elapsedMin.toFixed(2), perMinute: Math.round(perMinute), byPath: Object.fromEntries(byPath) }) });
  console.log("polling-budget", JSON.stringify({ elapsedMin: +elapsedMin.toFixed(2), perMinute: Math.round(perMinute), refused: rec.refused.length, byPath: Object.fromEntries([...byPath].sort((a, b) => b[1] - a[1])) }));

  expect(rec.refused, "no read is refused with 429").toEqual([]);
  // One shared board cycle every 4 s is 15 /api/tasks reads a minute, however many views use it.
  expect(boardTasksPerMinute).toBeLessThanOrEqual(20);
  expect(perMinute).toBeLessThan(100);
});

test("a hidden tab stops polling the board and resumes on return", async ({ page }) => {
  await seed(3);
  const rec = recorder(page);
  await signIn(page);
  await openHistory(page);
  await expect(historyRows(page).first()).toBeVisible();
  const hide = (hidden: boolean) => page.evaluate(h => {
    Object.defineProperty(document, "hidden", { configurable: true, get: () => h });
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (h ? "hidden" : "visible") });
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
  await hide(true);
  await page.waitForTimeout(1000); // let any in-flight cycle settle
  const hiddenAt = Date.now();
  await page.waitForTimeout(10_000);
  expect(rec.since(hiddenAt).filter(r => BOARD.has(r.path)), "no board read while hidden").toEqual([]);
  const shownAt = Date.now();
  await hide(false);
  await expect.poll(() => rec.since(shownAt).filter(r => r.path === "/api/tasks").length, { timeout: 2000 }).toBeGreaterThan(0);
});
