import { expect, test, type Page } from "@playwright/test";
import { A, boot, openMissions } from "./harness.js";

test("composer options and help are keyboard usable, responsive and preview only", async ({ context }, info) => {
  const h = await boot(4391, "composer-pill", { [A]: { provider: "fake" } });
  try {
    const page = await h.openApp(context);
    await openMissions(page);
    const form = page.getByRole("form", { name: "Command" });
    const goal = form.getByRole("textbox", { name: "What should Agentic OS do?" });
    const options = form.getByRole("button", { name: "Composer options" });
    const help = form.getByRole("button", { name: "Keyboard shortcuts and send behavior" });
    for (const scheme of ["dark", "light"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      // Missions is dark by default today. Exercise the existing shared light
      // palette explicitly without changing the rest of the application's theme.
      await page.evaluate(() => document.documentElement.classList.add("shell-overview"));
      await expect.poll(() => page.locator("html").evaluate(el => getComputedStyle(el).colorScheme)).toBe(scheme);
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
        await goal.fill("Inspect the parser");
        await expect(options).toBeVisible();
        await expect(form.getByRole("combobox", { name: "Repository", exact: true })).toBeHidden();
        await page.screenshot({ path: info.outputPath(`composer-${scheme}-${width}.png`) });
        await options.focus();
        await options.press("Enter");
        await expect(options).toHaveAttribute("aria-expanded", "true");
        await expect(form.getByRole("combobox", { name: "Repository", exact: true })).toBeVisible();
        await form.getByRole("combobox", { name: "Routing profile" }).selectOption("preserve-quota");
        await form.getByText("Context & constraints", { exact: true }).click();
        const constraints = form.getByRole("textbox", { name: "Constraints (one per line)" });
        await constraints.fill("Keep API compatibility");
        await page.screenshot({ path: info.outputPath(`composer-options-${scheme}-${width}.png`) });
        await constraints.press("Escape");
        await expect(options).toBeFocused();
        await expect(options).toHaveAttribute("aria-expanded", "false");
        await help.click();
        await expect(form.getByText(/Ctrl\/⌘\+Enter previews only/)).toBeVisible();
        await help.click();
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        // Reset the nested disclosure for the next viewport.
        await options.click();
        await form.getByText("Context & constraints", { exact: true }).click();
        await options.click();
      }
    }
    expect(h.built.tasks.list()).toHaveLength(0);
    await goal.press("Control+Enter");
    await expect(page.getByRole("region", { name: "Routing recommendation" })).toBeVisible();
    const [task] = h.built.tasks.list();
    expect(task?.goal).toBe("Inspect the parser");
    expect(task?.state).toBe("CREATED");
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
