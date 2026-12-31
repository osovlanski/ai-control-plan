/**
 * Chat Send with a leading @mention (docs/agentic-os-chat-send-plan.md, phase 3). A real in-process Control Plane with the
 * Composer on, a loopback fake Cockpit and fake assistants: no credentials and no quota spend.
 *
 * A mention asks for one agent: the plane runs exactly that agent or nobody. An agent that fails a filter
 * (here `fake-c`, disabled in workspace config, standing in for Codex on the agent lane) stops at the
 * preview with the plane's reason, and no other agent is used in its place.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { FakeAdapter } from "@agent-plane/adapters";
import type { AssistantId } from "@agent-plane/core";
import { boot, A, B, composerProbe, type Harness, openMissions, openPanel, pickRepository } from "./harness.js";

const C = "fake-c" as AssistantId;
const CODEX = "codex-full" as AssistantId;

/** Stands in for Codex in its own sandbox: the manifest such an entry declares, and a run that spends nothing. */
class SandboxedCodex extends FakeAdapter {
  override async describe() {
    const manifest = await super.describe();
    return { ...manifest, provider: "openai", harness: { ...manifest.harness!, approvalRelay: true, provisioning: "full" as const, provisioningContractVersion: "codex-profile-v1" } };
  }
}
import { fakeCockpit, FAKE_COCKPIT_TOKEN, type FakeCockpit } from "./fake-cockpit.js";

let root: string;
let repo: string;
let cockpit: FakeCockpit;
let h: Harness;
let consoleErrors: string[];

test.beforeEach(async ({ context }) => {
  root = mkdtempSync(join(tmpdir(), "chat-mention-"));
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
  h = await boot(4321, "chat-mention", { [A]: { provider: "fake" }, [B]: { provider: "fake" }, [C]: { provider: "fake", enabled: false } }, undefined, (config) => {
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

test("@fake-b runs on fake-b, not on the automatic choice, and the chip says you asked for it", async ({ context }) => {
  const { page, shell, goal } = await composer(context);
  const writes = countWrites(page);
  await pickRepository(shell, repo);
  await goal.fill(`@${B} Summarise the parser module`);
  await expect(shell.getByRole("status").filter({ hasText: `Asked for ${B}` })).toBeVisible();
  await goal.press("Enter");
  await expect(page).toHaveURL(/#\/shell\/[^/]+$/);
  // The mention is not part of the goal the agent receives.
  const [task] = tasksWith("Summarise the parser module");
  expect(tasksWith(`@${B} Summarise the parser module`)).toHaveLength(0);
  await expect.poll(() => h.built.tasks.get(task!.id)!.state).not.toBe("CREATED");
  expect(writes).toEqual({ create: 1, start: 1 });
  const runs = h.db.prepare("SELECT assistant_id FROM runs WHERE task_id = ?").all(task!.id) as Array<{ assistant_id: string }>;
  expect(runs.map(r => r.assistant_id)).toEqual([B]);
  await openPanel(page, "Agent");
  const chip = page.getByRole("group", { name: "Route" });
  await expect(chip).toContainText(`${B} · user-override`);
  await chip.locator("summary").click();
  await expect(chip).toContainText(`You asked for ${B}`);
});

test("an agent picked in the + menu runs the message, the same as a mention, and the next message is automatic again", async ({ context }) => {
  const { page, shell, goal } = await composer(context);
  await pickRepository(shell, repo);
  await shell.getByRole("button", { name: "Composer options" }).click();
  await shell.getByRole("menuitem", { name: /^Agent/ }).click();
  await shell.getByRole("menuitemradio", { name: new RegExp(`^${B} `) }).click();
  await expect(shell.getByRole("button", { name: `Agent: ${B}` })).toBeVisible();
  await goal.fill("Summarise the retry module");
  await goal.press("Enter");
  await expect(page).toHaveURL(/#\/shell\/[^/]+$/);
  const [task] = tasksWith("Summarise the retry module");
  const runs = () => h.db.prepare("SELECT assistant_id FROM runs WHERE task_id = ?").all(task!.id) as Array<{ assistant_id: string }>;
  await expect.poll(() => runs().map(r => r.assistant_id)).toEqual([B]);
  await openMissions(page);
  await expect(shell.getByRole("button", { name: "Agent: Automatic" })).toBeVisible();
});

test("@fake-c, which fails a filter, stops at a preview with the plane's reason and no other agent runs", async ({ context }, info) => {
  const { page, shell, goal } = await composer(context);
  const writes = countWrites(page);
  await pickRepository(shell, repo);
  await goal.fill(`@${C} Refactor the scheduler`);
  await goal.press("Enter");
  const proposal = page.getByRole("region", { name: "Routing recommendation" });
  await expect(proposal.getByRole("alert")).toContainText(`You asked for ${C}, and it can't take this mission: disabled in workspace config`);
  await expect(proposal.getByRole("alert")).toContainText("no other agent was used in its place");
  // Refused at the preview, so not even a mission is left behind.
  expect(writes).toEqual({ create: 0, start: 0 });
  expect(tasksWith("Refactor the scheduler")).toEqual([]);
  await page.screenshot({ path: info.outputPath("chat-mention-refused.png"), fullPage: true });
});

test("An unknown mention is refused in the composer before any request", async ({ context }) => {
  const { page, shell, goal } = await composer(context);
  const writes = countWrites(page);
  await pickRepository(shell, repo);
  await goal.fill("@claude Explain the retry policy");
  await goal.press("Enter");
  await expect(shell.getByRole("alert")).toContainText("No agent is called @claude");
  expect(writes).toEqual({ create: 0, start: 0 });
  expect(tasksWith("Explain the retry policy")).toHaveLength(0);
});

async function agentWorkspace() {
  await h.close();
  h = await boot(4321, "chat-mention-lane", {
    [A]: { provider: "fake", options: { agentUser: true } }, [B]: { provider: "fake" }, [CODEX]: { provider: "openai", options: { profiledCodex: true } },
  }, undefined, (config) => {
    config.repoAllowlist = [repo];
    config.policy.approvalMode = "auto-approve";
    config.execution = { harnessModes: { single: true }, agentUser: { user: "aos-agent", group: "aos", sudo: "/nonexistent/sudo", wrapper: "/nonexistent/run-as-agent", executable: "/nonexistent/claude", worktreesRoot: join(root, "worktrees"), profilesRoot: join(root, "profiles"), closeSchedule: join(root, "windows") } };
    config.registry.cockpit = { enabled: true, baseUrl: cockpit.url, tokenPath: join(root, "registry-token"), maxCacheAgeHours: 48 };
    config.composer.enabled = true;
    config.composer.policy.permitAmbient = true;
  }, new Map([[CODEX, new SandboxedCodex(CODEX, undefined, { harness: "codex" })]]));
}

test("with an agent user, a named sandboxed Codex starts as the main user and every other send still asks for the agent user", async ({ context }, info) => {
  await agentWorkspace();
  const { page, shell, goal } = await composer(context);
  const asked: unknown[] = [];
  page.on("request", r => { if (r.method() === "POST" && new URL(r.url()).pathname === "/api/tasks/preview") asked.push((r.postDataJSON() as { runAs?: string }).runAs ?? "main user"); });
  await pickRepository(shell, repo);

  // Another agent that the agent user cannot run is refused, as before.
  await goal.fill(`@${B} Explain the scheduler`);
  await goal.press("Enter");
  await expect(page.getByRole("region", { name: "Routing recommendation" }).getByRole("alert")).toContainText("cannot launch as the agent user");
  expect(tasksWith("Explain the scheduler")).toEqual([]);

  await goal.fill(`@${CODEX} Add the slug helper`);
  await expect(shell).toContainText(`${CODEX} runs as your main user, in its own sandbox`);
  await page.screenshot({ path: info.outputPath("codex-before-send.png") });
  await goal.press("Enter");
  await expect(page).toHaveURL(/#\/shell\/[^/]+$/);
  const [task] = tasksWith("Add the slug helper");
  const runs = () => h.db.prepare("SELECT assistant_id FROM runs WHERE task_id = ?").all(task!.id) as Array<{ assistant_id: string }>;
  await expect.poll(() => runs().map(r => r.assistant_id)).toEqual([CODEX]);
  expect(h.db.prepare("SELECT run_as FROM tasks WHERE id = ?").get(task!.id)).toEqual({ run_as: null });
  await page.screenshot({ path: info.outputPath("codex-started.png") });
  expect(asked).toEqual(["agent", "main user"]);
});

test("Send uses the workspace read at send time and stops if it is unreadable", async ({ context }, info) => {
  await agentWorkspace();
  let readable = false;
  await context.route("**/api/workspace", route => readable
    ? route.fulfill({ json: { execution: { agentUser: true }, repoAllowlist: ["/fixture/chat"] } })
    : route.fulfill({ body: "unreadable" }));
  const { page, shell, goal } = await composer(context);
  const writes = countWrites(page);
  const previews: unknown[] = [];
  page.on("request", r => { if (r.url().endsWith("/api/tasks/preview")) previews.push(r.postDataJSON()); });
  await goal.fill("Explain the scheduler");
  await goal.press("Enter");
  await expect.soft(shell.getByRole("alert")).toContainText("Could not read the workspace");
  expect.soft(previews).toHaveLength(0);
  await shell.locator("form").screenshot({ path: info.outputPath("workspace-unreadable.png") });
  readable = true;
  await goal.fill("Explain the scheduler again");
  const request = page.waitForRequest("**/api/tasks/preview");
  await goal.press("Enter");
  expect((await request).postDataJSON()).toMatchObject({ repoPath: "/fixture/chat", runAs: "agent" });
  expect(writes).toEqual({ create: 0, start: 0 });
});

for (const mode of ["changed", "unreadable"] as const) {
  test(`Send rechecks the ${mode} Codex manifest before granting the exception`, async ({ context }) => {
    await agentWorkspace();
    const { page, shell, goal } = await composer(context);
    await pickRepository(shell, repo);
    await goal.fill(`@${CODEX} Review the parser`);
    await expect(shell).toContainText("runs as your main user");
    await page.route("**/api/assistants", route => route.fulfill(mode === "changed"
      ? { json: [{ id: CODEX, provider: "openai", enabled: true, manifest: null }] }
      : { body: "unreadable" }));
    const preview = page.waitForRequest("**/api/tasks/preview");
    await goal.press("Enter");
    expect((await preview).postDataJSON().runAs).toBe("agent");
    await expect(shell).not.toContainText("runs as your main user");
    await expect(shell.getByRole("alert")).toContainText("cannot launch as the agent user");
    expect(tasksWith("Review the parser")).toHaveLength(0);
  });
}

test("switching away from Codex on a stopped Send restores the agent user", async ({ context }) => {
  await agentWorkspace();
  const { page, shell, goal } = await composer(context);
  await pickRepository(shell, repo);
  await page.route("**/api/tasks/preview", async route => {
    const response = await route.fetch();
    const body = await response.json();
    body.estimate.estimate.spend.billing = "api";
    await route.fulfill({ response, json: body });
  }, { times: 1 });
  await goal.fill(`@${CODEX} Review the parser`);
  await goal.press("Enter");
  const proposal = shell.getByRole("region", { name: "Routing recommendation" });
  await expect(proposal.getByRole("alert")).toContainText("Paid runs");
  await proposal.locator("summary").filter({ hasText: "Technical details" }).click();
  await proposal.locator("summary").filter({ hasText: "Routing evidence" }).click();
  const preview = page.waitForRequest("**/api/tasks/preview");
  await proposal.getByRole("button", { name: `Compose on ${A} instead` }).click();
  expect((await preview).postDataJSON()).toMatchObject({ on: A, runAs: "agent" });
  await expect(shell).not.toContainText("runs as your main user");
  await expect(proposal).toContainText(`Composed on ${A}`);
});
