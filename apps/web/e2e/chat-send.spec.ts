/**
 * Chat Send (docs/agentic-os-chat-send-plan.md, phase 0b). A real in-process Control Plane with the
 * Composer on, a loopback fake Cockpit and fake assistants: no credentials and no quota spend.
 *
 * Enter creates the mission with a proposal and starts exactly that route with `confirm`, once. A
 * missing repository, metered API billing and a route that changed before the start all stop at the
 * preview with the reason, and nothing starts. The billing and route-change answers are the plane's
 * real response shapes, rewritten in the browser: the fake provider is never billed and never drifts.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { boot, A, B, composerProbe, type Harness, openMissions, openPanel } from "./harness.js";
import { fakeCockpit, FAKE_COCKPIT_TOKEN, type FakeCockpit } from "./fake-cockpit.js";

let root: string;
let repo: string;
let cockpit: FakeCockpit;
let h: Harness;
/** The live plane config, so a test can switch `composer.requireRevision` the way an operator's config does. */
let planeConfig: { composer: { requireRevision: boolean }; repoAllowlist: string[]; models: { selection: { applyEffort?: true } } };
let consoleErrors: string[];

test.beforeEach(async ({ context }) => {
  root = mkdtempSync(join(tmpdir(), "chat-send-"));
  repo = join(root, "repo");
  mkdirSync(repo);
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "x" }));
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], {
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" },
  });
  git("init", "-q"); git("add", "."); git("commit", "-q", "-m", "init");
  const tokenPath = join(root, "registry-token");
  writeFileSync(tokenPath, `${FAKE_COCKPIT_TOKEN}\n`, { mode: 0o600 });
  cockpit = await fakeCockpit();
  h = await boot(4320, "chat-send", { [A]: { provider: "fake" }, [B]: { provider: "fake" } }, undefined, (config) => {
    planeConfig = config;
    config.repoAllowlist = [repo];
    config.policy.approvalMode = "auto-approve";
    config.execution = { harnessModes: { single: true } };
    config.registry.cockpit = { enabled: true, baseUrl: cockpit.url, tokenPath, maxCacheAgeHours: 48 };
    config.composer.enabled = true;
    config.composer.policy.permitAmbient = true;
  });
  consoleErrors = [];
  context.on("page", (page) => {
    page.on("console", (m) => { if (m.type() === "error" && !composerProbe(m) && !/status of 409/.test(m.text())) consoleErrors.push(m.text()); });
    page.on("pageerror", (e) => consoleErrors.push(e.message));
  });
});

test.afterEach(async () => {
  await h.close();
  await cockpit.close();
  rmSync(root, { recursive: true, force: true });
  expect(consoleErrors).toEqual([]);
});

async function composer(context: BrowserContext) {
  const page = await h.openApp(context);
  await openMissions(page);
  const shell = page.getByRole("region", { name: "Mission workspace" });
  const goal = shell.getByRole("textbox", { name: "What should Agentic OS do?" });
  return { page, shell, goal };
}

/** Counts the writes the browser sends, so "once" is observed on the wire and not inferred. */
function countWrites(page: Page) {
  const writes = { create: 0, start: 0 };
  page.on("request", (r) => {
    if (r.method() !== "POST") return;
    const path = new URL(r.url()).pathname;
    if (path === "/api/tasks") writes.create += 1;
    if (/^\/api\/tasks\/[^/]+\/start$/.test(path)) writes.start += 1;
  });
  return writes;
}

const tasksWith = (goal: string) => h.built.tasks.list().filter((t) => t.goal === goal);

test("Enter sends: one mission, started on the proposed route, with a route chip saying why", async ({ context }, info) => {
  const { page, shell, goal } = await composer(context);
  const writes = countWrites(page);
  await shell.getByRole("button", { name: "Composer options" }).click();
  await shell.getByRole("combobox", { name: "Repository" }).selectOption(repo);
  await goal.fill("Summarise the parser module");
  await page.screenshot({ path: info.outputPath("chat-send-ready.png"), fullPage: true });
  await goal.press("Enter");
  await goal.press("Enter").catch(() => undefined); // a second Enter while busy must not send again

  await expect(page).toHaveURL(/#\/shell\/[^/]+$/);
  const [task] = tasksWith("Summarise the parser module");
  expect(tasksWith("Summarise the parser module")).toHaveLength(1);
  await expect.poll(() => h.built.tasks.get(task!.id)!.state).not.toBe("CREATED");
  expect(writes).toEqual({ create: 1, start: 1 });
  // The run started on the assistant the proposal named, and the composition was bound, not skipped.
  const api = await h.privileged();
  const history = await (await api.get(`/api/tasks/${task!.id}/composition`)).json();
  expect(history.revisions).toHaveLength(1);
  await openPanel(page, "Agent");
  const chip = page.getByRole("group", { name: "Route" });
  await expect(chip).toContainText(new RegExp(`(${A}|${B}) · `));
  await chip.locator("summary").click();
  await expect(chip).toContainText("2 of 2 agents passed every filter");
  await page.screenshot({ path: info.outputPath("chat-send-started.png"), fullPage: true });

  // The repository is remembered for the next Send in this browser.
  await openMissions(page);
  await shell.getByRole("button", { name: "Composer options" }).click();
  await expect(shell.getByRole("combobox", { name: "Repository" })).toHaveValue(repo);
  await api.dispose();
});

test("Shift+Enter adds a line and sends nothing", async ({ context }) => {
  const { page, shell, goal } = await composer(context);
  const writes = countWrites(page);
  await shell.getByRole("button", { name: "Composer options" }).click();
  await shell.getByRole("combobox", { name: "Repository" }).selectOption(repo);
  await goal.fill("First line");
  await goal.press("Shift+Enter");
  await goal.pressSequentially("second line");
  await expect(goal).toHaveValue("First line\nsecond line");
  expect(writes).toEqual({ create: 0, start: 0 });
});

test("No repository stops at a preview and starts nothing", async ({ context }, info) => {
  const { page, shell, goal } = await composer(context);
  await goal.fill("Explain the retry policy");
  await goal.press("Enter");
  const proposal = page.getByRole("region", { name: "Routing recommendation" });
  await expect(proposal.getByRole("alert")).toContainText("No repository is selected");
  const [task] = tasksWith("Explain the retry policy");
  expect(h.built.tasks.get(task!.id)!.state).toBe("CREATED");
  await expect(shell.getByRole("button", { name: "Send", exact: true })).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("chat-send-no-repo.png"), fullPage: true });
});

/** Lets the plane handle the first `count` creates and loses only their answers. */
async function loseCreateAnswers(page: Page, count: number) {
  const lost = { answers: 0 };
  await page.route("**/api/tasks", async (route) => {
    if (route.request().method() !== "POST" || lost.answers >= count) return route.fallback();
    lost.answers += 1;
    await route.fetch();
    await route.abort("connectionreset");
  });
  return lost;
}
/** The browser logs each lost request itself; any other error still fails the test. */
const forgiveLostAnswers = () => { consoleErrors = consoleErrors.filter((text) => !/ERR_CONNECTION_RESET/.test(text)); };

// The 2026-12-24 report: the first Preview showed "Failed to fetch" although the plane had created the mission,
// and the second press created another one.
test("A lost answer is repeated as the same request: one mission from Preview, one mission and one run from Send", async ({ context }) => {
  const { page, shell, goal } = await composer(context);
  await shell.getByRole("button", { name: "Composer options" }).click();
  await shell.getByRole("combobox", { name: "Repository" }).selectOption(repo);
  const lost = await loseCreateAnswers(page, 1);
  await goal.fill("Move the database");
  await shell.getByRole("button", { name: "Preview routing" }).click();
  const recommendation = page.getByRole("region", { name: "Routing recommendation" });
  await expect(recommendation).toBeVisible();
  await expect(shell.getByRole("alert")).toHaveCount(0);
  expect(lost.answers).toBe(1);
  expect(tasksWith("Move the database")).toHaveLength(1);

  // A changed message is a new request, not a replay of the old one.
  await page.unroute("**/api/tasks");
  await loseCreateAnswers(page, 1);
  await goal.fill("Move the other database");
  await goal.press("Enter");
  await expect(page).toHaveURL(/#\/shell\/[\w-]+$/);
  expect(tasksWith("Move the other database")).toHaveLength(1);
  await h.waitForState(tasksWith("Move the other database")[0]!.id, "COMPLETED");
  forgiveLostAnswers();
});

test("When every repeat is lost too, the message says what happened and another press resumes the same request", async ({ context }, info) => {
  const { page, shell, goal } = await composer(context);
  await shell.getByRole("button", { name: "Composer options" }).click();
  await shell.getByRole("combobox", { name: "Repository" }).selectOption(repo);
  const lost = await loseCreateAnswers(page, 3);
  await goal.fill("Move the database");
  const preview = shell.getByRole("button", { name: "Preview routing" });
  await preview.click();
  await expect(shell.getByRole("alert")).toHaveText("The connection dropped before the plane's answer arrived. Press Preview routing again to retry this same request; it will not create a second mission.");
  expect(lost.answers).toBe(3);
  await page.screenshot({ path: info.outputPath("preview-lost-answer.png"), fullPage: true });
  await preview.click();
  await expect(page.getByRole("region", { name: "Routing recommendation" })).toBeVisible();
  expect(tasksWith("Move the database")).toHaveLength(1);
  forgiveLostAnswers();
});

// The Missions "1+2" report (2026-12-22): the repo-less preview said "Composed" with a digest, and "Run composed"
// answered a red "no composition revision for this start". The preview now says it cannot compose, and Run starts it.
test("No repository: the preview says it cannot compose, and Run recommended starts it route-only", async ({ context }, info) => {
  const { page, shell, goal } = await composer(context);
  const writes = countWrites(page);
  await goal.fill("1+2");
  await goal.press("Enter");
  const proposal = page.getByRole("region", { name: "Routing recommendation" });
  await expect(proposal.getByRole("alert")).toContainText("No repository is selected");
  // The route and composition fold under Technical details; the plain card above says enough to run.
  await proposal.locator(".shell-technical > summary").click();
  const composition = page.getByRole("region", { name: "Composition preview" });
  await expect(composition).toContainText("Not composed: skipped, no_repository");
  await expect(proposal.getByRole("button", { name: "Run composed" })).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("repo-less-preview.png"), fullPage: true });
  await proposal.getByRole("button", { name: "Run recommended" }).click();
  const [task] = tasksWith("1+2");
  await h.waitForState(task!.id, "COMPLETED");
  await expect(shell.getByText("no composition revision for this start")).toHaveCount(0);
  expect(writes.start).toBe(1);
});

test("No repository with composer.requireRevision: asks for one before anything is created, and one press sends", async ({ context }, info) => {
  planeConfig.composer.requireRevision = true;
  planeConfig.repoAllowlist = [repo, join(root, "chat")];
  const { page, goal } = await composer(context);
  const writes = countWrites(page);
  await goal.fill("1+2");
  await goal.press("Enter");
  const ask = page.getByRole("region", { name: "Choose a repository" });
  await expect(ask).toContainText("Not sent yet. Where should this run?");
  // The repository for questions comes first, and says what it is for.
  await expect(ask.getByRole("button")).toHaveText(["chat", "repo"]);
  await expect(ask).toContainText("questions that aren't about code");
  // Nothing on the screen says it is ready or waits for a confirmation, and no unstarted mission is left behind.
  await expect(page.getByRole("region", { name: "Routing recommendation" })).toHaveCount(0);
  await expect(page.getByText(/Ready to send|awaiting your confirmation/i)).toHaveCount(0);
  expect(tasksWith("1+2")).toHaveLength(0);
  expect(writes.start).toBe(0);
  await page.screenshot({ path: info.outputPath("ask-repo-desktop.png") });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath("ask-repo-phone.png") });
  // Preview still shows where it would go. It says that nothing can start, and offers no Run button.
  await goal.fill("1+2 again");
  await expect(ask).toHaveCount(0);
  await page.getByRole("button", { name: "Preview routing" }).click();
  const proposal = page.getByRole("region", { name: "Routing recommendation" });
  await expect(proposal.getByRole("heading", { name: /^Preview only: would go to / })).toBeVisible();
  await expect(proposal).toContainText("runs in a repository, and this one has none");
  await expect(proposal.getByRole("button", { name: /^Run/ })).toHaveCount(0);
  await expect(proposal.getByRole("region", { name: "Composition preview" })).toBeHidden();
  await proposal.locator(".shell-technical > summary").click();
  await expect(proposal).toContainText("nothing to confirm: this did not compose");
  await goal.fill("1+2");
  await goal.press("Enter");
  await ask.getByRole("button", { name: "repo", exact: true }).click();
  await expect(page).toHaveURL(/#\/shell\/[\w-]+$/);
  const [task] = tasksWith("1+2");
  await h.waitForState(task!.id, "COMPLETED");
  expect(tasksWith("1+2")).toHaveLength(1);
  expect(writes.start).toBe(1);
});

test("The preview names the model beside the agent, and an effort only when the start fixes it", async ({ context }, info) => {
  const { page, shell, goal } = await composer(context);
  const proposal = page.getByRole("region", { name: "Routing recommendation" });
  const title = proposal.getByRole("heading", { name: /^Ready to send to / });
  await goal.fill("Refactor the parser across modules");
  await shell.getByRole("button", { name: "Composer options" }).click();
  await shell.getByRole("combobox", { name: "Repository" }).selectOption(repo);
  await page.getByRole("button", { name: "Preview routing" }).click();
  await expect(proposal.getByRole("button", { name: "Run composed" })).toBeVisible();
  // The decision planned an effort, but this plane does not hand it over: it must not look decided.
  await expect(title).toHaveText(/^Ready to send to fake-a · \S+$/);
  await expect(proposal).toContainText("fake-a picks the effort when it starts.");
  await page.screenshot({ path: info.outputPath("model-desktop.png") });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await title.scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath("model-phone.png") });

  planeConfig.models.selection.applyEffort = true;
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.reload();
  await goal.fill("Refactor the parser across modules again");
  await shell.getByRole("button", { name: "Composer options" }).click();
  await shell.getByRole("combobox", { name: "Repository" }).selectOption(repo);
  await page.getByRole("button", { name: "Preview routing" }).click();
  await expect(title).toHaveText(/^Ready to send to fake-a · \S+ · (low|medium|high|xhigh|max) effort$/);
  await expect(proposal).not.toContainText("when it starts");
  await page.screenshot({ path: info.outputPath("effort-desktop.png") });
});

test("Metered API billing stops at a preview and starts nothing", async ({ context }, info) => {
  const { page, shell, goal } = await composer(context);
  const writes = countWrites(page);
  // The plane's own estimate answer, with billing rewritten to what an OpenRouter or Bedrock route says.
  // Read with the privileged credential: a browser request replayed from Node fails the plane's origin check.
  const api = await h.privileged();
  await page.route("**/api/tasks/*/estimate", async (route) => {
    const body = await (await api.get(new URL(route.request().url()).pathname)).json();
    body.estimate.spend.billing = "api";
    await route.fulfill({ status: 200, json: body });
  });
  await shell.getByRole("button", { name: "Composer options" }).click();
  await shell.getByRole("combobox", { name: "Repository" }).selectOption(repo);
  await goal.fill("Refactor the scheduler");
  await goal.press("Enter");
  const proposal = page.getByRole("region", { name: "Routing recommendation" });
  await expect(proposal.getByRole("alert")).toContainText("billed per use");
  await expect(proposal.getByRole("button", { name: /^Run (composed|recommended)$/ })).toBeVisible();
  const [task] = tasksWith("Refactor the scheduler");
  expect(h.built.tasks.get(task!.id)!.state).toBe("CREATED");
  expect(writes.start).toBe(0);
  await page.screenshot({ path: info.outputPath("chat-send-paid.png"), fullPage: true });
  await api.dispose();
});

test("A route that changed before the start stops at a preview and starts nothing", async ({ context }) => {
  const { page, shell, goal } = await composer(context);
  // The plane's 409 `route_changed` answer to a confirmed start whose route moved (API 2.14).
  await page.route("**/api/tasks/*/start", (route) => route.fulfill({
    status: 409, json: { error: "the route changed since it was proposed; nothing started", reason: "route_changed" },
  }));
  await shell.getByRole("button", { name: "Composer options" }).click();
  await shell.getByRole("combobox", { name: "Repository" }).selectOption(repo);
  await goal.fill("Tidy the CLI help text");
  await goal.press("Enter");
  const proposal = page.getByRole("region", { name: "Routing recommendation" });
  await expect(proposal.getByRole("alert")).toContainText("The route changed between the proposal and the start");
  const [task] = tasksWith("Tidy the CLI help text");
  expect(h.built.tasks.get(task!.id)!.state).toBe("CREATED");
});
