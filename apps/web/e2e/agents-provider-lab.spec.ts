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
    }, {
      // fake-1 is the model the configured fake runtime serves; gemini-3.6-flash is Lab evidence only.
      model: "fake-1", status: "eligible", attempts: 1, blockers: [],
      evidenceCount: 1, deferredCount: 0, recommendation: null,
    }],
  } }));
  await page.goto(`${h.origin}/#/agents`);

  const tabs = page.getByRole("tablist", { name: "Agents workspace" });
  const agents = tabs.getByRole("tab", { name: "Agents" });
  const providerLab = tabs.getByRole("tab", { name: "Lab" });
  await expect(agents).toHaveAttribute("aria-selected", "true");
  await agents.focus();
  await page.keyboard.press("ArrowRight");
  await expect(tabs.getByRole("tab", { name: "Models" })).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(providerLab).toBeFocused();
  await expect(providerLab).toHaveAttribute("aria-selected", "true");

  const panel = page.getByRole("tabpanel", { name: "Lab" });
  await expect(panel.getByRole("heading", { name: "Scheduled study", exact: true })).toBeVisible();
  await expect(panel).toContainText("Recommendation · operator approval required");
  await expect(panel).toContainText("This recommendation does not enable a model or alter routing.");
  await expect(panel.getByRole("button", { name: /Run|Apply|Enable/ })).toHaveCount(0);
  // Grouped by brand: the brand is the heading, the exact model ID sits behind the detail disclosure.
  const gemini = panel.getByRole("region", { name: "Gemini study" });
  const other = panel.getByRole("region", { name: "Other models study" });
  await expect(gemini.getByRole("heading", { name: "Gemini", exact: true })).toBeVisible();
  await expect(gemini.getByText("gemini-3.6-flash", { exact: true })).toBeHidden();
  await gemini.getByText("Model and study detail").click();
  await expect(gemini.getByText("gemini-3.6-flash", { exact: true })).toBeVisible();
  // A Lab candidate no configured runtime serves is marked as evidence only, never as runnable.
  await expect(gemini.locator(".provider-lab-runtime")).toHaveText("Lab evidence. Not a configured runtime");
  await expect(other.locator(".provider-lab-runtime")).toHaveText("Served by a configured runtime");
  // The other providers we tested are named honestly: no read route, and where the evidence is.
  const unread = panel.getByRole("region", { name: "Also tested, not shown here" });
  await expect(unread.getByRole("listitem")).toHaveCount(4);
  for (const brand of ["Gemini (manual runs)", "Ergo (Amazon)", "Ollama (local)", "Jev (TypeSafe)"]) {
    const item = unread.getByRole("listitem").filter({ hasText: brand });
    await expect(item.getByText("No read route yet")).toBeVisible();
    await expect(item.getByRole("link")).toHaveAttribute("href", /^https:\/\/github\.com\/osovlanski\/ai-control-plan\/blob\/main\/docs\//);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath("agents-provider-lab-390.png"), fullPage: true });
});

test("Provider Lab distinguishes no saved status from a passing study", async ({ context }) => {
  const page = await h.openApp(context);
  await page.route("**/api/provider-lab/status", (route) => route.fulfill({ json: {
    schemaVersion: "1", state: "not-configured", updatedAt: null, decisions: [],
  } }));
  await page.goto(`${h.origin}/#/agents`);
  await page.getByRole("tab", { name: "Lab" }).click();
  const panel = page.getByRole("tabpanel", { name: "Lab" });
  await expect(panel).toContainText("No scheduled study report is available on this Plane.");
  await expect(panel).not.toContainText("Study concluded");
  await expect(panel).not.toContainText("Recommendation");
  // The providers without a read route are still listed when no scheduled report exists.
  await expect(panel.getByRole("region", { name: "Also tested, not shown here" }).getByRole("listitem")).toHaveCount(4);
});
