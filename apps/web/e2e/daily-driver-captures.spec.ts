import { expect, test } from "@playwright/test";
import { boot, A } from "./harness.js";

let h: Awaited<ReturnType<typeof boot>>;

test.beforeEach(async () => {
  h = await boot(4205, "daily-driver-captures", { [A]: { provider: "fake" } }, undefined, config => {
    config.policy.approvalMode = "prompt-on-escalation";
    config.execution = { harnessModes: { single: true } };
  });
});
test.afterEach(async () => { await h.close(); });

test("capture current Overview and pending-approval journeys on desktop and phone", async ({ context }, info) => {
  const api = await h.privileged();
  const taskId = (await (await api.post("/api/tasks", {
    data: { goal: "Review the release plan [FAKE:APPROVAL]" },
  })).json()).taskId as string;
  await api.post(`/api/tasks/${taskId}/start`, { data: { assistantId: A } });
  await expect.poll(async () => (await (await api.get(`/api/tasks/${taskId}/sessions`)).json())[0]?.sessionState)
    .toBe("AWAITING_APPROVAL");

  const page = await h.openApp(context);
  const current = page.getByRole("region", { name: "Current mission" });
  await expect(current.getByRole("heading", { name: "Review the release plan [FAKE:APPROVAL]" })).toBeVisible();
  await expect(page.locator(".os-topbar").getByRole("status")).toHaveText("1 needs you · 0 running");
  const capture = async (name: string) => page.screenshot({
    path: info.outputPath(`${name}.png`), fullPage: true,
  });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await capture("overview-desktop");
  await page.setViewportSize({ width: 390, height: 844 });
  await capture("overview-mobile");

  await page.goto(`${h.origin}/#/shell/${taskId}`);
  const approval = page.getByRole("group", { name: "Mission approval" });
  await expect(approval).toBeVisible();
  expect(await approval.evaluate(el => {
    const transcript = document.querySelector('[aria-label="Mission transcript"]');
    const result = document.querySelector('[aria-label="Mission result and verification"]');
    return !!transcript && !!result &&
      !!(el.compareDocumentPosition(transcript) & Node.DOCUMENT_POSITION_FOLLOWING) &&
      !!(el.compareDocumentPosition(result) & Node.DOCUMENT_POSITION_FOLLOWING);
  })).toBe(true);
  await expect(approval.getByRole("button", { name: "Approve", exact: true })).toBeInViewport({ ratio: 0.9 });
  await capture("approval-mobile");
  await page.setViewportSize({ width: 1440, height: 1000 });
  await capture("approval-desktop");

  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await approval.getByRole("button", { name: "Approve", exact: true }).click();
  await h.waitForState(taskId, "COMPLETED");
  await expect(page.getByLabel("Mission transcript")).toContainText("run · ended");
  await api.dispose();
});
