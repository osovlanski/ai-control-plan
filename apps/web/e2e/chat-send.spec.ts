/**
 * Chat Send (docs/agentic-os-chat-send-plan.md, phase 0b). A real in-process Control Plane with the
 * Composer on, a loopback fake Cockpit and fake assistants: no credentials and no quota spend.
 *
 * Enter previews the mission, creates it and checks its preview digest at start, once. A question
 * needs no repository where the workspace has a place for one. Metered API billing and a route nobody can
 * confirm stop at the preview with the reason, and no mission exists; a route that changed after the create
 * leaves the one mission, not started. The billing and route-change answers are the plane's
 * real response shapes, rewritten in the browser: the fake provider is never billed and never drifts.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { boot, A, B, composerProbe, type Harness, openMissions, openHow, pickRepository } from "./harness.js";
import { fakeCockpit, FAKE_COCKPIT_TOKEN, type FakeCockpit } from "./fake-cockpit.js";

let root: string;
let repo: string;
let cockpit: FakeCockpit;
let h: Harness;
/** The live plane config, so a test can switch `composer.requireRevision` the way an operator's config does. */
let planeConfig: { composer: { requireRevision: boolean }; repoAllowlist: string[]; models: { selection: { applyEffort?: true } } };
let consoleErrors: string[];

test.beforeEach(async ({ context }, info) => {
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
    if (info.tags.includes("@quota")) {
      config.policy.approvalMode = "prompt-on-escalation";
      config.accounts = { enforce: true, defaultLimit: null, maxInheritedKeys: 3,
        groups: { acct: { provider: "fake", limit: 1, members: [{ assistant: A, runAs: "plane" }] } } };
    }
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

test("Try again keeps the confirmed agent and permission after the digest changes", async ({ context }) => {
  const { built, db } = h;
  const api = await h.privileged();
  const id = built.tasks.create({ goal: "Summarise the parser module", repoPath: repo }).taskId;
  const overrides = { policy: { permission: "read-only" } };
  const digest = async () => (await (await api.post(`/api/tasks/${id}/compose`, { data: { overrides } })).json()).compositionDigest;
  const compositionDigest = await digest();
  expect(compositionDigest).toBeTruthy();
  const launch = built.orchestrator.startTask.bind(built.orchestrator);
  built.orchestrator.startTask = (...args) => {
    built.orchestrator.startTask = launch;
    built.cooldowns.penalize(A, "failure", "temporary failure");
    return launch(...args);
  };
  const response = await api.post(`/api/tasks/${id}/start`, { data: { confirm: { assistantId: A, compositionDigest }, overrides } });
  expect(response.status()).toBe(200);
  await h.waitForState(id, "WAITING_INPUT");
  built.cooldowns.clear(A);
  const other = built.tasks.create({ goal: "Explain the parser", repoPath: repo }).taskId;
  expect((await api.post(`/api/tasks/${other}/start`, { data: { assistantId: A } })).status()).toBe(200);
  await h.waitForState(other, "COMPLETED");
  db.prepare("INSERT INTO quota_snapshots(assistant_id,window,used_percent,source,observed_at) VALUES (?, '5h', 41, 'runtime-probe', ?)").run(A, h.clock.now().toISOString());
  expect(await digest()).not.toBe(compositionDigest);
  const page = await h.openApp(context);
  await page.goto(`${h.origin}/#/shell/${id}`);
  const retry = page.waitForResponse(r => r.url().endsWith(`/${id}/start`));
  await page.getByRole("group", { name: "Why it stopped" }).getByRole("button", { name: "Try again" }).click();
  expect((await retry).status()).toBe(200);
  await h.waitForState(id, "COMPLETED");
  expect(db.prepare("SELECT assistant_id FROM execution_attempts WHERE task_id=? AND entered_at IS NOT NULL").pluck().all(id)).toEqual([A]);
  expect(db.prepare("SELECT DISTINCT json_extract(policy, '$.approval.mode') FROM execution_requests WHERE task_id=?").pluck().all(id)).toEqual(["read-only"]);
  await api.dispose();
});

for (const timing of ["at entry", "while queued"]) {
  test(`Send re-routes once when the recommended agent cools down ${timing}`, { tag: "@quota" }, async ({ context }) => {
    const { built, db } = h;
    const { page, shell, goal } = await composer(context);
    const api = await h.privileged();
    const cool = () => built.cooldowns.penalize(A, "failure", "temporary failure");
    let holder: string | undefined;
    if (timing === "while queued") {
      holder = built.tasks.create({ goal: "Hold the account [FAKE:APPROVAL]", repoPath: repo }).taskId;
      expect((await api.post(`/api/tasks/${holder}/start`, { data: { assistantId: A } })).status()).toBe(200);
      await expect.poll(() => db.prepare("SELECT 1 FROM approvals WHERE state='pending'").get()).toBeTruthy();
    } else {
      const launch = built.orchestrator.startTask.bind(built.orchestrator);
      built.orchestrator.startTask = (...args) => {
        if (args[1] === A) cool();
        return launch(...args);
      };
    }
    await pickRepository(shell, repo);
    const message = "Summarise the parser module";
    await goal.fill(message);
    const sent = page.waitForResponse(r => r.url().endsWith("/start") && r.request().method() === "POST");
    await shell.getByRole("button", { name: "Send", exact: true }).click();
    const response = await sent;
    expect(response.status()).toBe(holder ? 202 : 200);
    const { taskId, assistantId } = await response.json();
    expect(assistantId).toBe(A);
    if (holder) {
      cool();
      await built.scheduler.grantPass();
      await built.scheduler.cancel(holder);
    } else {
      await expect.poll(() => built.tasks.get(taskId)?.state).toMatch(/^WAITING_/);
      await built.scheduler.tick();
    }
    await expect.poll(() => built.tasks.get(taskId)?.state).toBe("COMPLETED");
    expect(tasksWith(message)).toHaveLength(1);
    expect(db.prepare("SELECT assistant_id FROM execution_attempts WHERE task_id=? AND entered_at IS NOT NULL").pluck().all(taskId)).toEqual([B]);
    expect(db.prepare("SELECT DISTINCT json_extract(policy, '$.approval.mode') FROM execution_requests WHERE task_id=?").pluck().all(taskId)).toEqual(["prompt-on-escalation"]);
    await api.dispose();
  });
}

test("Enter sends: one mission, started on the proposed route, with a route chip saying why", async ({ context }, info) => {
  const { page, shell, goal } = await composer(context);
  const writes = countWrites(page);
  await pickRepository(shell, repo);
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
  await expect((await openHow(page)).locator(".how-chosen")).toHaveText(new RegExp(`(${A}|${B})`));
  await page.screenshot({ path: info.outputPath("chat-send-started.png"), fullPage: true });

  // The repository is remembered for the next Send in this browser.
  await openMissions(page);
  await expect(shell.locator(".plus-chips")).toHaveText("repo");
  await api.dispose();
});

test("an app picked in the + menu is named in the request, and a mission that would run without it starts nothing", async ({ context }, info) => {
  const { page, shell, goal } = await composer(context);
  const writes = countWrites(page);
  // This plane has no Cockpit, so it can't attach the app: exactly the case that must not start.
  await page.route("**/api/installed-agents", route => route.fulfill({ json: [
    { id: "diy", name: "DIY Agent", version: "1.0.0", enabled: true, pinned: true, runtimes: ["claude-code"], toolCount: 6, effects: ["read"], packageDigest: "d" },
    { id: "trips", name: "Trips", version: "0.4.0", enabled: false, pinned: false, runtimes: [], toolCount: 1, effects: ["read"], packageDigest: "t" },
  ] }));
  await pickRepository(shell, repo);
  await shell.getByRole("button", { name: "Composer options" }).click();
  await shell.getByRole("menuitem", { name: /^App/ }).click();
  await expect(shell.getByRole("menuitemradio", { name: /^Trips Off/ })).toHaveAttribute("aria-disabled", "true");
  await shell.getByRole("menuitemradio", { name: "DIY", exact: true }).click();
  await goal.fill("Plan a shelf");
  const asked = page.waitForRequest(r => r.url().endsWith("/api/tasks/preview"));
  await goal.press("Enter");
  expect((await asked).postDataJSON().requiredAppId).toBe("diy");
  expect((await asked).postDataJSON().goal).toBe("Plan a shelf\n\nUse the DIY agent.");
  await expect(page.getByRole("region", { name: "Routing recommendation" }).getByRole("alert")).toContainText("You asked for DIY");
  const preview = page.getByRole("region", { name: "Routing recommendation" });
  await expect(preview.getByText(/Run it as one mission/)).toBeVisible();
  await expect(preview.getByRole("button", { name: "Start", exact: true })).toHaveCount(0);
  await preview.screenshot({ path: info.outputPath("required-app.png") });
  expect(writes).toEqual({ create: 0, start: 0 });
});

test("Shift+Enter adds a line and sends nothing", async ({ context }) => {
  const { page, shell, goal } = await composer(context);
  const writes = countWrites(page);
  await pickRepository(shell, repo);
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
  expect(tasksWith("Explain the retry policy")).toHaveLength(0);
  await expect(shell.getByRole("button", { name: "Send", exact: true })).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("chat-send-no-repo.png"), fullPage: true });
});

/** Lets the plane handle the first `count` posts to `path` (a create, by default) and loses only their answers. */
async function loseAnswers(page: Page, count: number, path = "/api/tasks") {
  const lost = { answers: 0 };
  await page.route(`**${path}`, async (route) => {
    if (route.request().method() !== "POST" || lost.answers >= count) return route.fallback();
    lost.answers += 1;
    await route.fetch();
    await route.abort("connectionreset");
  });
  return lost;
}
/** The browser logs each lost request itself; any other error still fails the test. */
const forgiveLostAnswers = () => { consoleErrors = consoleErrors.filter((text) => !/ERR_CONNECTION_RESET/.test(text)); };

test("A preview leaves no mission behind, however often it is read; Run creates the one it shows", async ({ context }, info) => {
  const { page, shell, goal } = await composer(context);
  const writes = countWrites(page);
  await pickRepository(shell, repo);
  const before = h.built.tasks.list().length;
  await goal.fill("Move the database");
  await shell.getByRole("button", { name: "Preview routing" }).click();
  const recommendation = page.getByRole("region", { name: "Routing recommendation" });
  await expect(recommendation.getByRole("button", { name: "Start", exact: true })).toBeVisible();
  await shell.getByRole("button", { name: "Re-route" }).click();
  await recommendation.getByText("Choose another agent", { exact: true }).click();
  await recommendation.getByRole("button", { name: `Choose ${B}` }).click();
  await expect(recommendation.getByRole("heading", { name: new RegExp(`^Ready to send to ${B}`) })).toBeVisible();
  expect(h.built.tasks.list()).toHaveLength(before);
  expect(writes).toEqual({ create: 0, start: 0 });
  await page.screenshot({ path: info.outputPath("preview-creates-nothing.png"), fullPage: true });

  await recommendation.getByRole("button", { name: "Start", exact: true }).click();
  await expect(page).toHaveURL(/#\/shell\/[\w-]+$/);
  const [task, ...others] = tasksWith("Move the database");
  expect(others).toEqual([]);
  await h.waitForState(task!.id, "COMPLETED");
  const api = await h.privileged();
  expect((await (await api.get(`/api/tasks/${task!.id}`)).json()).runs.map((x: { assistant_id: string }) => x.assistant_id)).toEqual([B]);
  await api.dispose();
});

// The 2026-12-24 report: a press showed "Failed to fetch" although the plane had created the mission,
// and the second press created another one.
test("A lost answer is repeated as the same request: one mission from Run, one mission and one run from Send", async ({ context }) => {
  const { page, shell, goal } = await composer(context);
  await pickRepository(shell, repo);
  const lost = await loseAnswers(page, 1);
  await goal.fill("Move the database");
  await shell.getByRole("button", { name: "Preview routing" }).click();
  await page.getByRole("region", { name: "Routing recommendation" }).getByRole("button", { name: "Start", exact: true }).click();
  await expect(page).toHaveURL(/#\/shell\/[\w-]+$/);
  expect(lost.answers).toBe(1);
  expect(tasksWith("Move the database")).toHaveLength(1);
  await h.waitForState(tasksWith("Move the database")[0]!.id, "COMPLETED");

  // A changed message is a new request, not a replay of the old one.
  await page.unroute("**/api/tasks");
  await loseAnswers(page, 1);
  await openMissions(page);
  await goal.fill("Move the other database");
  await goal.press("Enter");
  await expect.poll(() => tasksWith("Move the other database").length).toBe(1);
  await h.waitForState(tasksWith("Move the other database")[0]!.id, "COMPLETED");
  expect(tasksWith("Move the other database")).toHaveLength(1);
  forgiveLostAnswers();
});

// The 2026-12-25 report: the first press failed every time. Send asks for a preview first, and that one was never repeated.
test("A lost preview answer is asked for again by itself, from one press", async ({ context }) => {
  const { page, shell, goal } = await composer(context);
  await pickRepository(shell, repo);
  const lost = await loseAnswers(page, 2, "/api/tasks/preview");
  await goal.fill("Move the database");
  await goal.press("Enter");
  await expect(page).toHaveURL(/#\/shell\/[\w-]+$/);
  expect(lost.answers).toBe(2);
  expect(tasksWith("Move the database")).toHaveLength(1);
  forgiveLostAnswers();
});

test("When every repeat is lost too, the message says what happened and another press resumes the same request", async ({ context }, info) => {
  const { page, shell, goal } = await composer(context);
  await pickRepository(shell, repo);
  const lost = await loseAnswers(page, 3);
  await goal.fill("Move the database");
  await goal.press("Enter");
  await expect(shell.getByRole("alert")).toHaveText("The connection dropped before the plane's answer arrived. Press Send again to retry this same request; it will not start a second mission.");
  expect(lost.answers).toBe(3);
  await page.screenshot({ path: info.outputPath("send-lost-answer.png"), fullPage: true });
  await goal.press("Enter");
  await expect(page).toHaveURL(/#\/shell\/[\w-]+$/);
  expect(tasksWith("Move the database")).toHaveLength(1);
  forgiveLostAnswers();
});

// The Missions "1+2" report (2026-12-22): the repo-less preview said "Composed" with a digest, and "Run composed"
// answered a red "no composition revision for this start". The preview now says it cannot compose, and Run starts it.
test("No repository: the preview says it cannot compose, and Start runs it route-only", async ({ context }, info) => {
  const { page, shell, goal } = await composer(context);
  const writes = countWrites(page);
  await goal.fill("1+2");
  await goal.press("Enter");
  const proposal = page.getByRole("region", { name: "Routing recommendation" });
  await expect(proposal.getByRole("alert")).toContainText("No repository is selected");
  // The plain card above says enough to run; what the plane recorded is folded.
  await proposal.locator(".shell-technical > summary").click();
  await expect(proposal).toContainText("It starts with the agent alone, with no skills or tools added.");
  await proposal.getByText("The whole record", { exact: true }).click();
  const composition = page.getByRole("region", { name: "Composition preview" });
  await expect(composition).toContainText("Not composed: skipped, no_repository");
  await page.screenshot({ path: info.outputPath("repo-less-preview.png"), fullPage: true });
  await proposal.getByRole("button", { name: "Start", exact: true }).click();
  await expect.poll(() => tasksWith("1+2").length).toBe(1);
  await h.waitForState(tasksWith("1+2")[0]!.id, "COMPLETED");
  await expect(shell.getByText("no composition revision for this start")).toHaveCount(0);
  expect(writes.start).toBe(1);
});

/** The empty repository a workspace keeps for questions, as the box has it. */
function addQuestionRepo() {
  const chat = join(root, "chat");
  mkdirSync(chat);
  const git = (...args: string[]) => execFileSync("git", ["-C", chat, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args]);
  git("init", "-q"); git("commit", "-q", "--allow-empty", "-m", "init");
  planeConfig.repoAllowlist.push(chat);
  return chat;
}

test("A question needs no repository: Enter sends it, and nothing asks where it should run", async ({ context }, info) => {
  planeConfig.composer.requireRevision = true;
  const chat = addQuestionRepo();
  const { page, shell, goal } = await composer(context);
  await expect(shell.getByText("Question, no repository", { exact: true })).toBeVisible();
  // The place it runs in is not one more thing to choose.
  await shell.getByRole("button", { name: "Composer options" }).click();
  await shell.getByRole("menuitem", { name: /^Repository/ }).click();
  await expect(shell.getByRole("menuitemradio").locator("strong")).toHaveText(["repo", "No repository"]);
  await expect(shell.getByRole("menuitemradio", { name: /^No repository/ })).toHaveAttribute("aria-checked", "true");
  await page.screenshot({ path: info.outputPath("question-options.png") });
  await shell.getByRole("button", { name: "Composer options" }).click();
  await goal.fill("1+2");
  await page.screenshot({ path: info.outputPath("question-ready.png") });
  await goal.press("Enter");
  await expect(page).toHaveURL(/#\/shell\/[\w-]+$/);
  const [task] = tasksWith("1+2");
  expect(task!.repo_path).toBe(chat);
  await h.waitForState(task!.id, "COMPLETED");
  // The chat goes on without a repository too.
  const more = page.getByRole("textbox", { name: "Continue this chat" });
  await expect(more).toBeVisible();
  await expect(page.getByRole("form", { name: "Continue this chat" })).toContainText("Question, no repository");
  await page.screenshot({ path: info.outputPath("question-answered.png") });
  await more.fill("and 2+2");
  await more.press("Enter");
  await expect.poll(() => tasksWith("and 2+2").map(t => [t.repo_path, t.conversation_id])).toEqual([[chat, task!.id]]);
  await h.waitForState(tasksWith("and 2+2")[0]!.id, "COMPLETED");
});

test("No repository, no place for questions and composer.requireRevision: asks for one before anything is created, and one press sends", async ({ context }, info) => {
  planeConfig.composer.requireRevision = true;
  const { page, goal } = await composer(context);
  const writes = countWrites(page);
  await goal.fill("1+2");
  await goal.press("Enter");
  const ask = page.getByRole("region", { name: "Choose a repository" });
  await expect(ask).toContainText("Not sent yet. Where should this run?");
  await expect(ask.getByRole("button")).toHaveText(["repo"]);
  // Nothing on the screen says it is ready or waits for a confirmation, and no unstarted mission is left behind.
  await expect(page.getByRole("region", { name: "Routing recommendation" })).toHaveCount(0);
  await expect(page.getByText(/Ready to send|awaiting your confirmation/i)).toHaveCount(0);
  expect(tasksWith("1+2")).toHaveLength(0);
  expect(writes.start).toBe(0);
  await page.screenshot({ path: info.outputPath("ask-repo-desktop.png") });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath("ask-repo-phone.png") });
  // Preview still shows where it would go. It says that nothing can start, and offers no Start button.
  await goal.fill("1+2 again");
  await expect(ask).toHaveCount(0);
  await page.getByRole("button", { name: "Preview routing" }).click();
  const proposal = page.getByRole("region", { name: "Routing recommendation" });
  await expect(proposal.getByRole("heading", { name: /^Preview only: would go to / })).toBeVisible();
  await expect(proposal).toContainText("runs in a repository, and this one has none");
  await expect(proposal.getByRole("button", { name: "Start", exact: true })).toHaveCount(0);
  await expect(proposal.getByRole("region", { name: "Composition preview" })).toBeHidden();
  await proposal.locator(".shell-technical > summary").click();
  await proposal.getByText("The whole record", { exact: true }).click();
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
  await pickRepository(shell, repo);
  await page.getByRole("button", { name: "Preview routing" }).click();
  await expect(proposal.getByRole("button", { name: "Start", exact: true })).toBeVisible();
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
  await pickRepository(shell, repo);
  await page.getByRole("button", { name: "Preview routing" }).click();
  await expect(title).toHaveText(/^Ready to send to fake-a · \S+ · (low|medium|high|xhigh|max) effort$/);
  await expect(proposal).not.toContainText("when it starts");
  await page.screenshot({ path: info.outputPath("effort-desktop.png") });
});

test("Metered API billing stops at a preview and starts nothing", async ({ context }, info) => {
  const { page, shell, goal } = await composer(context);
  const writes = countWrites(page);
  // The plane's own preview answer, with billing rewritten to what an OpenRouter or Bedrock route says.
  // Read with the privileged credential: a browser request replayed from Node fails the plane's origin check.
  const api = await h.privileged();
  await page.route("**/api/tasks/preview", async (route) => {
    const body = await (await api.post("/api/tasks/preview", { data: route.request().postDataJSON() })).json();
    body.estimate.estimate.spend.billing = "api";
    await route.fulfill({ status: 200, json: body });
  });
  await pickRepository(shell, repo);
  await goal.fill("Refactor the scheduler");
  await goal.press("Enter");
  const proposal = page.getByRole("region", { name: "Routing recommendation" });
  await expect(proposal.getByRole("alert")).toContainText("billed per use");
  await expect(proposal.getByRole("button", { name: "Start", exact: true })).toBeVisible();
  expect(tasksWith("Refactor the scheduler")).toHaveLength(0);
  expect(writes).toEqual({ create: 0, start: 0 });
  await page.screenshot({ path: info.outputPath("chat-send-paid.png"), fullPage: true });
  await api.dispose();
});

for (const reason of ["route_changed", "composition_drift"]) test(`A route that changed before the start stops at a preview (${reason})`, async ({ context }) => {
  const { page, shell, goal } = await composer(context);
  // Handle both the historical confirmation response and digest-only drift.
  await page.route("**/api/tasks/*/start", (route) => route.fulfill({
    status: 409, json: { error: "the route changed since it was proposed; nothing started", reason },
  }));
  await pickRepository(shell, repo);
  await goal.fill("Tidy the CLI help text");
  await goal.press("Enter");
  const proposal = page.getByRole("region", { name: "Routing recommendation" });
  await expect(proposal.getByRole("alert")).toContainText("The route changed between the proposal and the start");
  const [task] = tasksWith("Tidy the CLI help text");
  expect(h.built.tasks.get(task!.id)!.state).toBe("CREATED");
  // Running the new route starts that same mission.
  await page.unroute("**/api/tasks/*/start");
  await proposal.getByRole("button", { name: "Start", exact: true }).click();
  await h.waitForState(task!.id, "COMPLETED");
  expect(tasksWith("Tidy the CLI help text")).toHaveLength(1);
});
