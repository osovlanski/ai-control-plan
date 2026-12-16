/**
 * The notifier's awaiting-approval link (`#/missions/<id>/approval`, docs/autopilot/notifier.md).
 *
 * It opens the mission page scrolled to, and focused on, the approval waiting now. The URL carries no
 * approval ID, no tool name and no action: the page reads the approval from the plane like any other
 * visit, and answering still takes a press on Approve or Deny in the signed-in session. A plain
 * `#/missions/<id>` link does not move focus. Fake provider, no credentials.
 */
import { expect, test } from "@playwright/test";
import { boot, A, type Harness } from "./harness.js";

let h: Harness;
test.beforeEach(async () => {
  h = await boot(4340, "approval-link", { [A]: { provider: "fake" } }, undefined, config => {
    config.policy.approvalMode = "prompt-on-escalation";
    config.execution = { harnessModes: { single: true } };
  });
});
test.afterEach(async () => { await h.close(); });

test("the approval link focuses the pending approval card and answers nothing", async ({ context }, info) => {
  const api = await h.privileged();
  const id = (await (await api.post("/api/tasks", { data: { goal: "Ship the changelog fix [FAKE:APPROVAL]" } })).json()).taskId as string;
  await api.post(`/api/tasks/${id}/start`, { data: { assistantId: A } });
  const durable = async () => (await (await api.get(`/api/tasks/${id}/events`)).json()) as Array<{ type: string }>;
  await expect.poll(async () => (await durable()).some(e => e.type === "approval.requested")).toBe(true);

  const answers: string[] = [];
  const page = await h.openApp(context);
  page.on("request", r => { if (r.method() === "POST" && r.url().endsWith("/input")) answers.push(r.url()); });

  // The plain mission link shows the card but leaves focus alone.
  await page.goto(`${h.origin}/#/missions/${id}`);
  const card = page.getByRole("group", { name: "Approval requested" });
  await expect(card).toBeVisible();
  await expect(card).not.toBeFocused();

  // The approval link, as the notifier sends it, lands on the card.
  await page.goto(`${h.origin}/#/missions/${id}/approval`);
  await page.reload();
  await expect(card).toBeVisible();
  await expect(card).toBeFocused();
  await expect(page.getByRole("button", { name: "Approve", exact: true })).not.toBeFocused();
  await expect(page.getByRole("heading", { name: id, exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath("approval-link-focused.png"), fullPage: true });

  // Nothing was answered by opening the link; the owner presses Approve.
  expect(answers).toEqual([]);
  await card.getByRole("button", { name: "Approve", exact: true }).click();
  await expect(card).toHaveCount(0);
  expect(answers).toHaveLength(1);
  await h.waitForState(id, "COMPLETED");

  // After the answer the same link opens the mission with no approval card and no error.
  await page.goto(`${h.origin}/#/missions/${id}/approval`);
  await page.reload();
  await expect(page.getByRole("heading", { name: id, exact: true })).toBeVisible();
  await expect(card).toHaveCount(0);
});
