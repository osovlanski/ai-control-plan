/** A Hebrew request and answer read right to left wherever they appear, next to a page that reads left to right. */
import { expect, test, type Locator } from "@playwright/test";
import { FakeAdapter } from "@agent-plane/adapters";
import { A, boot, type Harness, openHistory } from "./harness.js";

const GOAL = "ענה במשפט אחד: מה 17 כפול 3?";
const ANSWER = "17 כפול 3 הוא 51.";

let h: Harness;
test.afterEach(async () => { await h.close(); });

/** Where a piece of the text is painted, so the check reads the drawn order and not an attribute. */
const left = (el: Locator, part: string) => el.evaluate((node, text) => {
  const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
  for (let t = walker.nextNode(); t; t = walker.nextNode()) {
    const at = t.textContent!.indexOf(text);
    if (at < 0) continue;
    const range = document.createRange();
    range.setStart(t, at); range.setEnd(t, at + text.length);
    return range.getBoundingClientRect().left;
  }
  throw new Error(`"${text}" is not in the element`);
}, part);

async function readsRightToLeft(el: Locator, first: string, last: string) {
  await expect(el).toBeVisible();
  expect(await left(el, first), `"${first}" is drawn right of "${last}"`).toBeGreaterThan(await left(el, last));
}

test("a Hebrew mission reads right to left in the composer, the chat, the history, the Overview and the details", async ({ context }, info) => {
  h = await boot(4345, "rtl-text", { [A]: { provider: "fake" } }, undefined, config => { config.execution = { harnessModes: { single: true } }; },
    new Map([[A, new FakeAdapter(A, { ok: true, events: [{ type: "message", summary: ANSWER, payload: { text: ANSWER } }] })]]));
  const api = await h.privileged();
  const id = (await (await api.post("/api/tasks", { data: { goal: GOAL } })).json()).taskId as string;
  await api.post(`/api/tasks/${id}/start`, { data: { assistantId: A } });
  await h.waitForState(id, "COMPLETED");
  await api.dispose();
  const page = await h.openApp(context);
  for (const [name, width, height] of [["desktop", 1440, 900], ["phone", 390, 844]] as const) {
    await page.setViewportSize({ width, height });
    await page.goto(`${h.origin}/#/shell`);
    const composer = page.getByRole("textbox", { name: "What should Agentic OS do?" });
    await composer.fill(GOAL);
    await expect(composer).toHaveCSS("direction", "rtl");
    await composer.fill("What is 17 times 3?");
    await expect(composer).toHaveCSS("direction", "ltr");
    await composer.fill("");
    await openHistory(page);
    await readsRightToLeft(page.getByRole("complementary", { name: "Mission history" }).locator("strong", { hasText: GOAL }), "ענה", "?");

    await page.goto(`${h.origin}/#/shell/${id}`);
    const chat = page.getByRole("region", { name: "Mission workspace" });
    await readsRightToLeft(chat.getByRole("heading", { name: GOAL, level: 1 }), "ענה", width > 700 ? "?" : "במשפט");
    await readsRightToLeft(chat.locator(".chat-request p"), "ענה", "?");
    await readsRightToLeft(chat.locator(".chat-reply p"), "17", "51");
    // The answer stays on the agent's side of the chat.
    const reply = (await chat.locator(".chat-reply").boundingBox())!, asked = (await chat.locator(".chat-request").boundingBox())!;
    expect(reply.x).toBeLessThan(asked.x);
    await page.screenshot({ path: info.outputPath(`rtl-chat-${name}.png`) });

    await page.goto(`${h.origin}/#/overview`);
    const current = page.getByRole("region", { name: "Current mission" });
    await readsRightToLeft(current.getByRole("heading", { name: GOAL }), "ענה", "?");
    await readsRightToLeft(current.locator(".calm-answer p"), "17", "51");
    await page.screenshot({ path: info.outputPath(`rtl-overview-${name}.png`) });

    await page.goto(`${h.origin}/#/missions/${id}`);
    const main = page.getByRole("main");
    await readsRightToLeft(main.locator(".task-detail-title"), "ענה", "?");
    await readsRightToLeft(main.locator(".rich-text p", { hasText: ANSWER }).first(), "17", "51");
    await page.screenshot({ path: info.outputPath(`rtl-details-${name}.png`) });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
});
