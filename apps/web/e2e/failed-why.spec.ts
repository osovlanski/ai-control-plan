/**
 * A mission that failed before the agent took a step says that it failed and why. A real in-process Control Plane
 * that refuses the run by itself: the fake Claude reports the startup inventory that a real one sent when an
 * installed app's tool server did not start. No quota spend.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { FakeAdapter } from "@agent-plane/adapters";
import type { AssistantId, NormalizedEvent, ProfileRuntimeEvidence, RunHandle } from "@agent-plane/core";
import { boot, type Harness } from "./harness.js";
import { fakeCockpit, FAKE_COCKPIT_TOKEN, type FakeCockpit } from "./fake-cockpit.js";

const CLAUDE = "personal-claude";
const REASON = "It failed. Career's tool server did not start.";
class ServerDown extends FakeAdapter {
  override async *events(handle: RunHandle): AsyncIterable<NormalizedEvent> {
    for await (const event of super.events(handle)) {
      const evidence = (event.payload as { profileEvidence?: ProfileRuntimeEvidence } | undefined)?.profileEvidence;
      yield evidence ? { ...event, payload: { ...event.payload, profileEvidence: { ...evidence, ok: false,
        checks: evidence.checks.map(c => c.name === "runtime_mcp" ? { ...c, ok: false, detail: "servers not serving: installed_career_server (failed)" } : c) } } } : event;
    }
  }
}
let root: string, repo: string, cockpit: FakeCockpit, h: Harness;

test.beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "failed-why-"));
  repo = join(root, "repo");
  mkdirSync(repo);
  writeFileSync(join(repo, "package.json"), "{}");
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
  for (const a of [["init", "-q"], ["add", "."], ["commit", "-q", "-m", "init"]]) execFileSync("git", ["-C", repo, ...a], { env });
  const tokenPath = join(root, "registry-token");
  writeFileSync(tokenPath, `${FAKE_COCKPIT_TOKEN}\n`, { mode: 0o600 });
  cockpit = await fakeCockpit();
  h = await boot(4362, "failed-why", { [CLAUDE]: { provider: "fake" } }, undefined, c => {
    c.repoAllowlist = [repo];
    c.policy.approvalMode = "auto-approve";
    c.execution = { harnessModes: { single: true } };
    c.registry.cockpit = { enabled: true, baseUrl: cockpit.url, tokenPath, maxCacheAgeHours: 48 };
    c.composer.enabled = true;
    c.composer.policy.permitAmbient = true;
  }, new Map([[CLAUDE, new ServerDown(CLAUDE as AssistantId)]]));
});
test.afterEach(async () => {
  await h.close();
  await cockpit.close();
  rmSync(root, { recursive: true, force: true });
});

test("a mission whose app did not start says so in the chat, the panel and the details", async ({ context }, info) => {
  const api = await h.privileged();
  const id = (await (await api.post("/api/tasks", { data: { goal: "בנה את הפרופיל שלי מקורות החיים", repoPath: repo } })).json()).taskId as string;
  expect((await api.post(`/api/tasks/${id}/start`, { data: {} })).ok()).toBe(true);
  await h.waitForState(id, "FAILED");
  const page = await h.openApp(context);
  for (const [name, width, height] of [["desktop", 1280, 900], ["phone", 390, 844]] as const) {
    await page.setViewportSize({ width, height });
    await page.goto(`${h.origin}/#/overview`);
    await page.goto(`${h.origin}/#/shell/${id}`);
    const chat = page.locator(".mission-conversation");
    await expect(chat.locator(".chat-failure")).toHaveText(REASON);
    await chat.getByRole("button", { name: "Show steps" }).click();
    await expect(chat).toContainText("It ended before the agent took a step.");
    await expect(page.locator("body")).not.toContainText("It answered directly");
    await chat.getByRole("button", { name: "How it got here" }).click();
    const panel = page.getByRole("complementary", { name: "How it got here" });
    await expect(panel).toContainText(REASON);
    await expect(panel).toContainText("installed_career_server (failed)");
    await page.screenshot({ path: info.outputPath(`chat-${name}.png`) });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.goto(`${h.origin}/#/missions/${id}`);
    await expect(page.locator(".task-detail .chat-failure")).toContainText(REASON);
    await page.screenshot({ path: info.outputPath(`details-${name}.png`) });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
});
