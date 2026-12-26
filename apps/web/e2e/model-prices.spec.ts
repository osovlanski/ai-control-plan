import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { createAnthropicPriceSource } from "../../api/src/modules/anthropic-prices.js";
import { A, boot, Clock, showDiagnostics, type Harness } from "./harness.js";

// Price proposals (API 2.51) over a saved copy of the price page, with Sonnet 5.6 made dearer. Never the network.
const PAGE = readFileSync(new URL("../../api/test/fixtures/anthropic-pricing.md", import.meta.url), "utf8");
const dearer = (output: number) => PAGE.split("\n")
  .map(line => line.startsWith("| Claude Sonnet 5.6 |") ? line.replace("$2 /", "$3 /").replace("$10 /", `$${output} /`) : line).join("\n");
let h: Harness;
let page: string;
let errors: string[];
test.beforeEach(async ({ context }) => {
  const clock = new Clock();
  clock.current = new Date("2026-12-24T07:00:00Z");
  page = dearer(15);
  const source = createAnthropicPriceSource(() => clock.current);
  h = await boot(4401, "model-prices", { [A]: { provider: "fake" } }, clock, undefined, undefined,
    [{ name: source.name, collect: () => source.collect({ fetch: (async () => new Response(page)) as typeof fetch }) }]);
  errors = [];
  context.on("page", tab => {
    tab.on("pageerror", error => errors.push(error.message));
    tab.on("console", m => { if (m.type() === "error" && !/status of 409/.test(m.text())) errors.push(m.text()); });
  });
});
test.afterEach(async () => { await h.close(); expect(errors).toEqual([]); });

test("Refresh proposes the page's prices, and one is saved only when a person approves the numbers shown", async ({ context }, info) => {
  const tab = await h.openApp(context);
  await showDiagnostics(tab);
  await tab.getByRole("link", { name: "Agents", exact: true }).click();
  const list = tab.getByRole("region", { name: /model prices? to approve/ });
  const agents = tab.getByRole("tab", { name: "Agents", exact: true });
  const catalog = tab.getByRole("tab", { name: "Models", exact: true });
  await expect(catalog).toBeVisible();
  await expect(list).toHaveCount(0);

  await catalog.click();
  await tab.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(list).toContainText("2 model prices to approve");
  await expect(list.getByRole("listitem").filter({ hasText: "claude-sonnet-5-6" }))
    .toContainText("Changed: input $2 → $3 · output $10 → $15 · cache read $0.1 · cache write $2.5");
  await expect(list.getByRole("listitem").filter({ hasText: "claude-fable-5" })).toContainText("New price: input $10 · output $50");
  await expect(tab.getByRole("table", { name: "Models", exact: true }).getByRole("row", { name: /Claude Sonnet 5\.6/ })).toContainText("$2 / $10");
  // Prices that wait for a person are on the first tab too, not only beside the catalog.
  await agents.click();
  await expect(list).toContainText("2 model prices to approve");
  await tab.screenshot({ path: info.outputPath("proposals.png"), fullPage: true });
  await tab.setViewportSize({ width: 390, height: 844 });
  expect(await tab.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await list.scrollIntoViewIfNeeded();
  await tab.screenshot({ path: info.outputPath("proposals-phone.png") });
  await tab.setViewportSize({ width: 1280, height: 900 });

  // The page moves on while the old numbers are on screen: the approval is refused and the new ones are shown.
  const saved = () => (h.db.prepare("SELECT COUNT(*) AS n FROM model_prices WHERE pricing_version > '2026-12-24'").get() as { n: number }).n;
  page = dearer(16);
  await h.built.modelCatalog.refresh();
  await list.getByRole("button", { name: "Approve all 2" }).click();
  await expect(list.getByRole("status")).toContainText("Nothing was approved");
  await expect(list).toContainText("output $10 → $16");
  expect(saved()).toBe(0);

  await list.getByRole("button", { name: "Approve the price of claude-sonnet-5-6" }).click();
  await expect(list).toContainText("1 model price to approve");
  await expect(list.getByRole("status")).toContainText("claude-sonnet-5-6: price saved.");
  expect(saved()).toBe(1);
  await list.getByRole("button", { name: "Approve the price of claude-fable-5" }).click();
  await expect(tab.getByText("claude-fable-5: price saved.")).toBeVisible();
  await expect(list).toHaveCount(0);
  expect(saved()).toBe(2);
});
