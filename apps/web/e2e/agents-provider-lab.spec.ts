import { expect, test } from "@playwright/test";
import { A, boot, type Harness } from "./harness.js";

let h: Harness;
test.beforeEach(async () => { h = await boot(4289, "agents-provider-lab", { [A]: { provider: "fake" } }); });
test.afterEach(async () => { await h.close(); });

const saved = (decisions: object[]) => ({ schemaVersion: "1", state: "available", updatedAt: new Date(Date.now() - 3_600_000).toISOString(), decisions });
const elsewhere = [["Gemini, By hand", "The evidence file on GitHub"], ["Ergo, Amazon", "The Ergo report on GitHub"], ["Ollama, On a Mac", "How to run it, on GitHub"], ["Jev, TypeSafe", "The project log on GitHub"]] as const;

test("the Lab is a rack of test tubes: each says what was asked and what came out, and nothing can be switched on from it", async ({ context }, info) => {
  const page = await h.openApp(context);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route("**/api/provider-lab/status", (route) => route.fulfill({ json: saved([
    { model: "gemini-3.6-flash", status: "recommend", attempts: 3, blockers: [], evidenceCount: 3, deferredCount: 0, recommendation: "operator_approval_required" },
    // fake-1 is the model the configured fake runtime serves; gemini-3.6-flash is Lab evidence only.
    { model: "fake-1", status: "eligible", attempts: 1, blockers: [], evidenceCount: 1, deferredCount: 0, recommendation: null },
  ]) }));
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

  await expect(page.getByRole("heading", { level: 1 })).toHaveText("One study passed.");
  const panel = page.getByRole("tabpanel", { name: "Lab" });
  const tubes = panel.getByRole("group", { name: "Studies" }).getByRole("button");
  const study = panel.locator("#lab-study");
  await expect(tubes).toHaveCount(6);
  await expect(panel.getByRole("button", { name: /Run|Apply|Enable|Use/ })).toHaveCount(0);
  // It opens on the study that passed, and says that passing switched nothing on.
  await expect(tubes.first()).toHaveAttribute("aria-pressed", "true");
  await expect(study).toContainText("It passed, on 3 tries that counted.");
  await expect(study).toContainText("Nothing is switched on yet.");
  await expect(study.getByText("gemini-3.6-flash", { exact: true })).toBeHidden();
  await study.getByText("Details").click();
  await expect(study.getByText("gemini-3.6-flash", { exact: true })).toBeVisible();
  await expect(study).toContainText("No agent here runs it.");
  await panel.getByRole("button", { name: "Other model, Try 2 of 6. 1 of 6 tries counted, 0 put off" }).click();
  await expect(study).toContainText("1 try counted.");
  await study.getByText("Details").click();
  await expect(study).toContainText("An agent here can run it.");
  // The studies this Plane does not read say so, and where their results are.
  for (const [name, link] of elsewhere) {
    await panel.getByRole("button", { name: `${name}. Its results are kept elsewhere` }).click();
    await expect(study.getByRole("link", { name: link })).toHaveAttribute("href", /^https:\/\/github\.com\/osovlanski\/ai-control-plan\/blob\/main\/docs\//);
  }
  for (const width of [320, 390, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath(`agents-lab-${width}.png`), fullPage: true });
  }
});

test("six tries that were put off read as no answer, with the reason behind Details", async ({ context }, info) => {
  const page = await h.openApp(context);
  const why = "Inconclusive. 0 of 6 attempts usable. Provider throttled 6 (HTTP 429).";
  await page.route("**/api/provider-lab/status", (route) => route.fulfill({ json: saved([
    { model: "gemini-3.5-flash-lite", status: "concluded", attempts: 6, blockers: [why], evidenceCount: 0, deferredCount: 6, recommendation: null }]) }));
  await page.goto(`${h.origin}/#/agents`);
  await page.getByRole("tab", { name: "Lab" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("One study ended without an answer.");
  const study = page.locator("#lab-study");
  await expect(study).toContainText("All 6 tries were put off, so there is nothing to judge by.");
  await expect(study.getByText(why)).toBeHidden();
  await study.getByText("Details").click();
  await expect(study.getByText(why)).toBeVisible();
  await page.screenshot({ path: info.outputPath("agents-lab-put-off.png"), fullPage: true });
});

test("no saved status and a failed read are not a passing study", async ({ context }) => {
  const page = await h.openApp(context);
  let fail = false;
  await page.route("**/api/provider-lab/status", (route) => fail
    ? route.fulfill({ status: 500, json: { error: "Provider Lab status is invalid or unavailable" } })
    : route.fulfill({ json: { schemaVersion: "1", state: "not-configured", updatedAt: null, decisions: [] } }));
  await page.goto(`${h.origin}/#/agents`);
  await page.getByRole("tab", { name: "Lab" }).click();
  const panel = page.getByRole("tabpanel", { name: "Lab" });
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("No study is scheduled.");
  await expect(panel.getByRole("link", { name: "the Lab’s runbook" })).toBeVisible();
  // The studies without a read route are still on the rack.
  await expect(panel.getByRole("group", { name: "Studies" }).getByRole("button")).toHaveCount(4);
  fail = true;
  await page.getByRole("tab", { name: "Agents" }).click();
  await page.getByRole("tab", { name: "Lab" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("The Lab can’t be read.");
  await expect(panel.getByRole("alert")).toContainText("Could not read the saved Lab status.");
});
