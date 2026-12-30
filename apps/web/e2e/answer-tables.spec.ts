/** An answer with a table and links: drawn as such in the chat and on Home, and nothing in it widens the page or calls out. */
import { expect, test, type Page } from "@playwright/test";
import { FakeAdapter } from "@agent-plane/adapters";
import { A, boot, type Harness } from "./harness.js";

const ANSWER = `Sonnet was the quickest, and Opus took most of the work this week.

| Agent | Missions | Passed first time | Average minutes |
|---|---|---|---|
| Claude, Opus | 1,018 | 83% | 14 |
| Claude, Sonnet | 11 | 82% | 8 |
| Codex | 7 | 71% | 11 |

The numbers come from [Traces, this week](#/traces), and the rules are in https://github.com/osovlanski/ai-control-plan.
This one is not what it says: [github.com/login](https://evil.example/login). This one is no link: [open](javascript:alert(1)).

![picture](https://evil.example/p.png)

| סוכן | משימות | הערה |
|---|---|---|
| Claude | 18 | עבד על רוב הקוד |
| קודקס | 7 | בדק את Claude |

| Mission | Repository | Branch | Started | Finished | Model | Checks | Commit |
|---|---|---|---|---|---|---|---|
| Weekly summary page | ai-control-plan | claude/weekly-summary-page | 2026-12-29 09:14 | 2026-12-29 09:42 | claude-opus-5-6 | all passed | c8c526b |

| Broken | table |
|---|
| stays | text |`;

let h: Harness;
test.afterEach(async () => { await h.close(); });
const fits = (page: Page) => expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);

test("tables and links in an answer are drawn, and nothing in it widens the page or calls another site", async ({ context }, info) => {
  h = await boot(4364, "answer-tables", { [A]: { provider: "fake" } }, undefined, config => { config.execution = { harnessModes: { single: true } }; },
    new Map([[A, new FakeAdapter(A, { ok: true, events: [{ type: "message", summary: "Sonnet was the quickest.", payload: { text: ANSWER } }] })]]));
  const api = await h.privileged();
  const id = (await (await api.post("/api/tasks", { data: { goal: "How did the agents do this week?" } })).json()).taskId as string;
  await api.post(`/api/tasks/${id}/start`, { data: { assistantId: A } });
  await h.waitForState(id, "COMPLETED");
  await api.dispose();
  const page = await h.openApp(context);
  const outside: string[] = [];
  context.on("request", r => { if (new URL(r.url()).hostname.endsWith("evil.example")) outside.push(r.url()); });

  for (const [name, width, height] of [["desktop", 1440, 900], ["phone", 390, 844]] as const) {
    await page.setViewportSize({ width, height });
    await page.goto(`${h.origin}/#/shell/${id}`);
    const answer = page.getByRole("region", { name: "Mission workspace" }).locator(".chat-reply");
    const tables = answer.getByRole("table");
    await expect(tables).toHaveCount(3);
    await expect(tables.first().getByRole("cell", { name: "1,018" })).toHaveCSS("text-align", "right");
    await expect(answer).toContainText("| Broken | table |");
    // The wide one scrolls in its own frame.
    const wide = answer.locator(".rich-table").last();
    if (name === "phone") expect(await wide.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
    await fits(page);
    // The Hebrew one starts on the right.
    const [first, second] = await Promise.all(["סוכן", "משימות"].map(n => tables.nth(1).getByRole("columnheader", { name: n }).boundingBox()));
    expect(first!.x).toBeGreaterThan(second!.x);

    await expect(answer.getByRole("link")).toHaveCount(3);
    await expect(answer).toContainText("github.com/login (evil.example)");
    await expect(answer.locator(".rich-host")).toHaveCSS("display", "inline");
    await expect(answer).toContainText("[open](javascript:alert(1))");
    await expect(answer.locator("img")).toHaveCount(0);
    await tables.first().scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath(`answer-${name}.png`) });
    await answer.locator(".rich-table").last().scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath(`answer-end-${name}.png`) });
  }

  // The bars come from the same cells, one numeric column at a time.
  for (const [name, width, height] of [["desktop", 1440, 900], ["phone", 390, 844]] as const) {
    await page.setViewportSize({ width, height });
    await page.goto(`${h.origin}/#/shell/${id}`);
    const answer = page.getByRole("region", { name: "Mission workspace" }).locator(".chat-reply");
    // The wide table with one row and no numbers has no switch.
    const show = answer.getByRole("group", { name: "Show as" });
    await expect(show).toHaveCount(2);
    if (name === "desktop") for (const one of await show.all()) await one.getByRole("button", { name: "Chart" }).click();
    await expect(answer.getByRole("table")).toHaveCount(1);
    const first = answer.locator(".rich-chart").first(), row = (who: string) => first.getByRole("listitem").filter({ hasText: who });
    const long = async (who: string) => (await row(who).locator("i b").boundingBox())!.width;
    const pick = first.getByRole("group", { name: "Column" });
    await pick.getByRole("button", { name: "Missions" }).click();
    await expect(row("Claude, Opus")).toContainText("1,018");
    expect(await long("Codex")).toBeLessThan(await long("Claude, Opus") / 50);
    await pick.getByRole("button", { name: "Average minutes" }).click();
    expect(await long("Claude, Sonnet") / await long("Claude, Opus")).toBeCloseTo(8 / 14, 1);
    // Hebrew bars grow from the right.
    const hebrew = answer.locator(".rich-chart").nth(1).locator("i");
    const [box, bar] = [(await hebrew.nth(1).boundingBox())!, (await hebrew.nth(1).locator("b").boundingBox())!];
    expect(bar.x + bar.width).toBeCloseTo(box.x + box.width, 0);
    await fits(page);
    await first.scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath(`chart-${name}.png`) });
  }
  const [opened] = await Promise.all([context.waitForEvent("page"), page.getByRole("link", { name: "Traces, this week" }).click()]);
  await expect(opened).toHaveURL(/#\/traces$/);
  expect(await opened.evaluate(() => window.opener)).toBeNull();
  expect(outside).toEqual([]);
});
