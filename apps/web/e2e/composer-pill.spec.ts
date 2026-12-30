import { expect, test, type Page } from "@playwright/test";
import { A, boot, openMissions } from "./harness.js";

test("the + menu is keyboard usable, stays on screen, and only sets up the next message", async ({ context }, info) => {
  const h = await boot(4391, "composer-pill", { [A]: { provider: "fake" } });
  try {
    const page = await h.openApp(context);
    await openMissions(page);
    const form = page.getByRole("form", { name: "Command" });
    const goal = form.getByRole("textbox", { name: "What should Agentic OS do?" });
    const options = form.getByRole("button", { name: "Composer options" });
    const help = form.getByRole("button", { name: "Keyboard shortcuts and send behavior" });
    const row = (name: RegExp) => form.getByRole("menuitem", { name });
    for (const scheme of ["dark", "light"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await expect.poll(() => page.locator("html").evaluate(el => getComputedStyle(el).colorScheme)).toBe(scheme);
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
        await goal.fill("Inspect the parser");
        await expect(form.getByRole("menu")).toHaveCount(0);
        await page.screenshot({ path: info.outputPath(`composer-${scheme}-${width}.png`) });
        await options.focus();
        await options.press("Enter");
        await expect(options).toHaveAttribute("aria-expanded", "true");
        // The first row has the focus, the arrows go round, and each row says what it is for.
        await expect(row(/^Repository/)).toBeFocused();
        await page.keyboard.press("ArrowUp");
        await expect(row(/^Limits/)).toBeFocused();
        await page.keyboard.press("Home");
        for (const name of [/^Repository Where the work happens/, /^App /, /^Agent /, /^Limits /]) await expect(row(name)).toBeInViewport({ ratio: 1 });
        await page.screenshot({ path: info.outputPath(`composer-options-${scheme}-${width}.png`) });
        // Right goes in, Left comes back to the same row, and a pick closes the menu and shows in the box.
        await row(/^Agent/).press("ArrowRight");
        await expect(form.getByRole("menuitemradio", { name: /^Automatic/ })).toBeFocused();
        await page.keyboard.press("ArrowLeft");
        await expect(row(/^Agent/)).toBeFocused();
        await page.keyboard.press("Enter");
        await form.getByRole("menuitemradio", { name: /^Save my quota/ }).click();
        await expect(form.getByRole("menu")).toHaveCount(0);
        await expect(goal).toBeFocused();
        await expect(form.getByRole("button", { name: /Save my quota$/ }).filter({ visible: true }).first()).toBeVisible();
        await options.click();
        await row(/^Limits/).click();
        await form.getByRole("textbox", { name: "Constraints (one per line)" }).fill("Keep API compatibility");
        await page.screenshot({ path: info.outputPath(`composer-limits-${scheme}-${width}.png`) });
        // Escape goes back one step, then closes.
        await page.keyboard.press("Escape");
        await expect(row(/^Limits/)).toBeFocused();
        await expect(row(/^Limits/)).toContainText("1 set");
        await page.keyboard.press("Escape");
        await expect(options).toBeFocused();
        await expect(options).toHaveAttribute("aria-expanded", "false");
        await options.click();
        await help.click();
        await expect(form.getByText(/Ctrl\/⌘\+Enter previews only/)).toBeVisible();
        await page.keyboard.press("Escape");
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        // The box takes a pick off where it shows it.
        await form.getByRole("button", { name: "Remove 1 limit" }).click();
        await expect(form.getByRole("button", { name: "1 limit", exact: true })).toHaveCount(0);
        await options.click();
        await row(/^Agent/).click();
        await form.getByRole("menuitemradio", { name: /^Automatic/ }).click();
      }
    }
    expect(h.built.tasks.list()).toHaveLength(0);
    await goal.press("Control+Enter");
    await expect(page.getByRole("region", { name: "Routing recommendation" })).toBeVisible();
    expect(h.built.tasks.list()).toHaveLength(0);
  } finally { await h.close(); }
});

async function installRecognition(page: Page) {
  await page.addInitScript(() => {
    class FakeRecognition {
      lang = "";
      continuous = false;
      interimResults = false;
      onresult: ((event: unknown) => void) | null = null;
      onerror: ((event: unknown) => void) | null = null;
      onend: (() => void) | null = null;
      start() { Object.assign(window, { fakeRecognition: this }); }
      stop() { this.onend?.(); }
      abort() { Object.assign(window, { voiceAborted: true }); }
    }
    Object.assign(window, { SpeechRecognition: FakeRecognition });
  });
  await page.reload();
}

test("dictation adds final text without sending, handles denial and stops on navigation", async ({ context }) => {
  const h = await boot(4392, "composer-voice", { [A]: { provider: "fake" } });
  try {
    const page = await h.openApp(context);
    await installRecognition(page);
    await openMissions(page);
    const form = page.getByRole("form", { name: "Command" });
    const goal = form.getByRole("textbox", { name: "What should Agentic OS do?" });
    await goal.fill("Review");
    await form.getByRole("button", { name: "Composer options" }).click();
    await form.getByRole("combobox", { name: "Dictation language" }).selectOption("he-IL");
    await form.getByRole("button", { name: "Composer options" }).click();
    await form.getByRole("button", { name: "Start dictation" }).click();
    const emit = (text: string, final: boolean) => page.evaluate(({ text, final }) => {
      const r = Reflect.get(window, "fakeRecognition");
      r.onresult({ resultIndex: 0, results: [{ isFinal: final, 0: { transcript: text } }] });
    }, { text, final });
    expect(await page.evaluate(() => Reflect.get(window, "fakeRecognition").lang)).toBe("he-IL");
    await emit("interim", false);
    await expect(goal).toHaveValue("Review");
    await emit("the screenshot", true);
    await expect(goal).toHaveValue("Review the screenshot");
    expect(h.built.tasks.list()).toHaveLength(0);
    await form.getByRole("button", { name: "Stop dictation" }).click();
    await form.getByRole("button", { name: "Start dictation" }).click();
    await page.evaluate(() => Reflect.get(window, "fakeRecognition").onerror({ error: "not-allowed" }));
    await expect(form.getByRole("alert")).toContainText("Microphone access was denied");
    await form.getByRole("button", { name: "Start dictation" }).click();
    await page.evaluate(() => { window.location.hash = "#/overview"; });
    await expect.poll(() => page.evaluate(() => Reflect.get(window, "voiceAborted"))).toBe(true);
    expect(h.built.tasks.list()).toHaveLength(0);
  } finally { await h.close(); }
});

test("unsupported browsers do not render a microphone", async ({ context }) => {
  await context.addInitScript(() => Object.assign(window, { SpeechRecognition: undefined, webkitSpeechRecognition: undefined }));
  const h = await boot(4393, "composer-unsupported", { [A]: { provider: "fake" } });
  try {
    const page = await h.openApp(context);
    await openMissions(page);
    const form = page.getByRole("form", { name: "Command" });
    await expect(form.getByRole("button", { name: "Start dictation" })).toHaveCount(0);
    await expect(form.getByRole("textbox", { name: "What should Agentic OS do?" })).toBeVisible();
  } finally { await h.close(); }
});
