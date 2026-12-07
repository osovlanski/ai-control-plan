import { expect, test } from "@playwright/test";
import { A, boot, type Harness } from "./harness.js";

let h: Harness;
test.beforeEach(async () => { h = await boot(4289, "agents-provider-lab", { [A]: { provider: "fake" } }); });
test.afterEach(async () => { await h.close(); });

test("Provider Lab is a read-only Agents tab with explicit approval status", async ({ context }, info) => {
  const page = await h.openApp(context);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route("**/api/provider-lab/status", (route) => route.fulfill({ json: {
    schemaVersion: "1",
    state: "available",
    updatedAt: "2026-12-07T16:00:00.000Z",
    decisions: [{
      model: "gemini-3.6-flash", status: "recommend", attempts: 3, blockers: [],
      evidenceCount: 3, deferredCount: 0, recommendation: "operator_approval_required",
    }],
  } }));
  await page.goto(`${h.origin}/#/agents`);

  const tabs = page.getByRole("tablist", { name: "Agents workspace" });
  const runtimes = tabs.getByRole("tab", { name: "Runtimes" });
  const providerLab = tabs.getByRole("tab", { name: "Provider Lab" });
  await expect(runtimes).toHaveAttribute("aria-selected", "true");
  await runtimes.focus();
  await page.keyboard.press("ArrowRight");
  await expect(providerLab).toBeFocused();
  await expect(providerLab).toHaveAttribute("aria-selected", "true");

  const panel = page.getByRole("tabpanel", { name: "Provider Lab" });
  await expect(panel.getByRole("heading", { name: "Scheduled Gemini study" })).toBeVisible();
  await expect(panel).toContainText("Recommendation · operator approval required");
  await expect(panel).toContainText("This recommendation does not enable a model or alter routing.");
  await expect(panel.getByRole("button", { name: /Run|Apply|Enable/ })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath("agents-provider-lab-390.png"), fullPage: true });
});

test("Provider Lab distinguishes no saved status from a passing study", async ({ context }) => {
  const page = await h.openApp(context);
  await page.route("**/api/provider-lab/status", (route) => route.fulfill({ json: {
    schemaVersion: "1", state: "not-configured", updatedAt: null, decisions: [],
  } }));
  await page.goto(`${h.origin}/#/agents`);
  await page.getByRole("tab", { name: "Provider Lab" }).click();
  const panel = page.getByRole("tabpanel", { name: "Provider Lab" });
  await expect(panel).toContainText("No scheduled study report is available on this Plane.");
  await expect(panel).not.toContainText("Study concluded");
  await expect(panel).not.toContainText("Recommendation");
});
