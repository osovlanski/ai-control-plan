/**
 * Needs-you count on the tab title and the app icon badge (U2). The Badging API is replaced by a
 * recorder in the page, because headless Chromium has no installed app to show an icon on. Fake
 * provider, no credentials.
 */
import { expect, test } from "@playwright/test";
import { boot, A, type Harness } from "./harness.js";

let h: Harness;
test.beforeEach(async () => {
  h = await boot(4341, "app-badge", { [A]: { provider: "fake" } }, undefined, config => {
    config.policy.approvalMode = "prompt-on-escalation";
    config.execution = { harnessModes: { single: true } };
  });
});
test.afterEach(async () => { await h.close(); });

test("a mission waiting on approval puts (1) in the title and on the icon, and both clear on answer", async ({ context }, info) => {
  const api = await h.privileged();
  const id = (await (await api.post("/api/tasks", { data: { goal: "Ship the changelog fix [FAKE:APPROVAL]" } })).json()).taskId as string;
  await api.post(`/api/tasks/${id}/start`, { data: { assistantId: A } });
  const durable = async () => (await (await api.get(`/api/tasks/${id}/events`)).json()) as Array<{ type: string }>;
  await expect.poll(async () => (await durable()).some(e => e.type === "approval.requested")).toBe(true);

  await context.addInitScript(() => {
    const calls: string[] = [];
    (window as unknown as { __badge: string[] }).__badge = calls;
    Object.defineProperty(navigator, "setAppBadge", { value: async (n?: number) => { calls.push(`set:${n}`); } });
    Object.defineProperty(navigator, "clearAppBadge", { value: async () => { calls.push("clear"); } });
  });
  const page = await h.openApp(context);
  const badge = () => page.evaluate(() => (window as unknown as { __badge: string[] }).__badge);

  await expect(page).toHaveTitle(/^\(1\) .* · Agentic OS$/);
  await expect.poll(badge).toContain("set:1");
  await page.screenshot({ path: info.outputPath("title-count.png") });

  // A route change rewrites the title; the count stays.
  await page.goto(`${h.origin}/#/overview`);
  await expect(page).toHaveTitle(/^\(1\) Overview · Agentic OS$/);

  await page.goto(`${h.origin}/#/missions/${id}`);
  await page.getByRole("group", { name: "Approval requested" }).getByRole("button", { name: "Approve", exact: true }).click();
  await h.waitForState(id, "COMPLETED");
  await expect(page).toHaveTitle(/^[^(].* · Agentic OS$/, { timeout: 20_000 });
  await expect.poll(badge).toContain("clear");
});
