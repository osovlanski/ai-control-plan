import { expect, test } from "@playwright/test";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { A, boot, openHistory } from "./harness.js";

test("Mission Ideas save, edit and move durable drafts without creating tasks", async ({ context, request }) => {
  const harness = await boot(4298, "mission-ideas", { [A]: { provider: "fake" } });
  try {
    const page = await harness.openApp(context);
    await page.setViewportSize({ width: 1440, height: 900 });
    const system = page.getByRole("navigation", { name: "System" });
    const main = page.getByRole("main");
    await system.getByRole("link", { name: "Missions", exact: true }).click();
    await openHistory(page);
    const goal = main.getByRole("region", { name: "Mission workspace" })
      .getByRole("textbox", { name: "What should Agentic OS do?" });
    await goal.fill("Keep my unsent shell goal");
    const views = main.getByRole("navigation", { name: "Mission views" });
    await views.getByRole("link", { name: "Ideas", exact: true }).press("Enter");
    await expect(system.getByRole("link", { name: "Missions", exact: true })).toHaveAttribute("aria-current", "page");

    await main.getByRole("button", { name: "New idea" }).click();
    const create = main.getByRole("form", { name: "New idea" });
    await create.getByLabel("Title").fill("Plan an overnight run");
    await create.getByLabel("Goal", { exact: true }).fill("Compare running now and overnight.");
    await create.getByLabel("Done when").fill("Both estimates are visible.");
    await create.getByLabel("Open question").fill("What about weekends?");
    await create.getByLabel("Reference link").fill("https://example.com/reference");
    await create.getByRole("button", { name: "Save idea" }).click();

    const idea = main.getByRole("region", { name: "Ideas", exact: true }).getByRole("button", { name: /^Plan an overnight run/ });
    await expect(idea).toHaveAttribute("aria-pressed", "true");
    const panel = main.getByRole("article", { name: "Plan an overnight run" });
    await expect(panel).toBeVisible();
    await panel.getByRole("button", { name: "Close" }).click();
    await expect(panel).toHaveCount(0);
    await expect(idea).toBeFocused();
    await views.getByRole("link", { name: "Conversations", exact: true }).click();
    await expect(goal).toHaveValue("Keep my unsent shell goal");
    await views.getByRole("link", { name: "Ideas", exact: true }).click();
    await page.reload();
    await idea.press("Space");
    await expect(panel.getByText("What about weekends?")).toBeVisible();
    await expect(main.getByRole("link", { name: "Open reference" })).toHaveAttribute("href", "https://example.com/reference");

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(panel).toContainText("Revision 1");
    await expect(panel).toContainText("Both estimates are visible");
    await expect(panel).toBeInViewport({ ratio: 0.9 });
    // One press moves it a step closer, and saves a revision.
    await panel.getByRole("button", { name: "Think it through" }).click();
    await expect(main.getByRole("region", { name: "Needs clarification" })).toContainText("Plan an overnight run");
    await expect(panel).toContainText("Revision 2");
    expect(harness.built.tasks.list()).toHaveLength(0);

    await panel.getByRole("button", { name: "Edit" }).click();
    const edit = main.getByRole("form", { name: "Edit idea" });
    // Escape asks before it drops what was written.
    const goalField = edit.locator("textarea").first();
    await goalField.fill("Compare the two nights.");
    page.once("dialog", dialog => dialog.dismiss());
    await page.keyboard.press("Escape");
    await expect(goalField).toHaveValue("Compare the two nights.");
    await edit.getByLabel("Status").selectOption("ready_to_plan");
    await edit.getByRole("button", { name: "Save idea" }).click();
    await expect(main.getByRole("region", { name: "Ready to plan" })).toContainText("Plan an overnight run");
    const search = main.getByRole("searchbox", { name: "Search ideas" });
    const only = (stage: string) => main.getByRole("region", { name: stage, exact: true }).getByRole("button", { name: new RegExp(`^${stage} \\d+$`) });
    await search.fill("  WEEKENDS  ");
    await expect(main.getByRole("region", { name: "Ready to plan" })).toContainText("Plan an overnight run");
    await only("Ideas").click();
    await expect(main.getByRole("status").filter({ hasText: "No matching ideas." })).toBeVisible();
    await expect(main.getByRole("region", { name: "Ready to plan" })).toHaveCount(0);
    await only("Ideas").click();
    await only("Ready to plan").click();
    await expect(main.getByRole("region", { name: "Ideas", exact: true })).toHaveCount(0);
    await expect(main.getByRole("region", { name: "Ready to plan" })).toContainText("Plan an overnight run");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await page.reload();
    await expect(main.getByRole("region", { name: "Ready to plan" })).toContainText("Plan an overnight run");
    expect(harness.built.tasks.list()).toHaveLength(0);
    expect((await request.get(`${harness.origin}/api/mission-ideas`)).status()).toBe(401);
  } finally {
    await harness.close();
  }
});

test("Mission Ideas reject stale edits and make repeated saves safe", async () => {
  const harness = await boot(4298, "mission-ideas-revision", { [A]: { provider: "fake" } });
  const api = await harness.privileged();
  try {
    const path = `/api/mission-ideas/${randomUUID()}`;
    const draft = { title: "A draft", goal: "A goal", stage: "idea", success: "", question: "", referenceUrl: "", expectedRevision: 0 };
    const create = await api.put(path, { data: draft });
    expect(create.status()).toBe(200);
    const saved = await create.json();
    const retry = await api.put(path, { data: draft });
    expect(await retry.json()).toEqual(saved);
    expect((await api.put(path, { data: { ...draft, expectedRevision: 1, referenceUrl: "javascript:alert(1)" } })).status()).toBe(400);
    const edit = await api.put(path, { data: { ...draft, expectedRevision: 1, goal: "Revised" } });
    expect(await edit.json()).toMatchObject({ revision: 2, goal: "Revised" });
    expect((await api.put(path, { data: { ...draft, expectedRevision: 1, goal: "Stale" } })).status()).toBe(409);
    expect(await (await api.get("/api/mission-ideas")).json()).toEqual([await edit.json()]);
  } finally {
    await api.dispose();
    await harness.close();
  }
});

test("a ready idea fills the Shell draft and protects existing edits", async ({ context }) => {
  const harness = await boot(4298, "mission-ideas-open-in-shell", { [A]: { provider: "fake" } });
  const api = await harness.privileged();
  try {
    const draft = {
      title: "Review overnight estimates",
      goal: "Compare running now and overnight.",
      success: "Both estimates are visible.",
      question: "What about weekends?",
      referenceUrl: "https://example.com/reference",
      expectedRevision: 0,
    };
    const id = randomUUID();
    const path = `/api/mission-ideas/${id}`;
    const ready = await api.put(path, { data: { ...draft, stage: "ready_to_plan" } });
    expect(ready.ok()).toBe(true);
    const saved = await ready.json();
    const early = await api.put(`/api/mission-ideas/${randomUUID()}`, {
      data: { ...draft, title: "Unplanned idea", stage: "idea" },
    });
    expect(early.ok()).toBe(true);

    const page = await harness.openApp(context);
    await page.goto(`${page.url().split("#")[0]}#/shell`);
    await openHistory(page);
    const main = page.getByRole("main");
    const shell = main.getByRole("region", { name: "Mission workspace" });
    const views = main.getByRole("navigation", { name: "Mission views" });
    const goal = shell.getByRole("textbox", { name: "What should Agentic OS do?" });
    const openIdea = async (stage: string, title: string) => {
      await main.getByRole("region", { name: stage, exact: true }).getByRole("button", { name: title }).click();
      const panel = main.getByRole("article", { name: title });
      await expect(panel).toBeVisible();
      return panel.getByRole("button", { name: "Start a mission" });
    };

    await views.getByRole("link", { name: "Ideas", exact: true }).click();
    await expect(await openIdea("Ideas", "Unplanned idea")).toHaveCount(0);
    await (await openIdea("Ready to plan", draft.title)).click();
    await expect(goal).toBeFocused();
    await expect(goal).toHaveValue(draft.goal);
    // What the idea said about success is in the box as limits; a press on them shows the words.
    await shell.getByRole("button", { name: "3 limits", exact: true }).click();
    const constraints = shell.getByRole("textbox", { name: "Constraints (one per line)" });
    await expect(constraints).toHaveValue(`What success looks like: ${draft.success}\nOpen question: ${draft.question}\nReference: ${draft.referenceUrl}`);
    await goal.fill("Keep this change");

    await views.getByRole("link", { name: "Ideas", exact: true }).click();
    const open = await openIdea("Ready to plan", draft.title);
    page.once("dialog", dialog => dialog.dismiss());
    await open.click();
    await expect(open).toBeVisible();
    await views.getByRole("link", { name: "Conversations", exact: true }).click();
    await expect(goal).toHaveValue("Keep this change");

    await views.getByRole("link", { name: "Ideas", exact: true }).click();
    const replace = await openIdea("Ready to plan", draft.title);
    page.once("dialog", dialog => dialog.accept());
    await replace.click();
    await expect(goal).toHaveValue(draft.goal);
    await expect(shell.getByRole("button", { name: "Preview routing" })).toBeEnabled();
    expect(harness.built.tasks.list()).toHaveLength(0);
    expect(await (await api.get("/api/mission-ideas")).json()).toContainEqual(saved);

    const changedIdea = await api.put(path, { data: { ...draft, goal: "New source goal", stage: "ready_to_plan", expectedRevision: 1 } });
    expect(await changedIdea.json()).toMatchObject({ revision: 2 });
    await goal.fill("Edited mission goal");
    const created = page.waitForResponse(response => response.url().endsWith("/api/tasks") &&
      response.request().method() === "POST" && response.status() === 201);
    await shell.getByRole("button", { name: "Preview routing" }).click();
    await expect(shell.getByRole("button", { name: "Start", exact: true })).toBeVisible();
    expect(harness.built.tasks.list()).toHaveLength(0);
    await shell.getByRole("button", { name: "Start", exact: true }).click();
    const { taskId } = await (await created).json();
    await expect(page).toHaveURL(new RegExp(`#/shell/${taskId}$`));
    const sourceIdea = { ideaId: id, revision: 1 };
    expect(await (await api.get(`/api/tasks/${taskId}`)).json()).toMatchObject({
      goal: "Edited mission goal", sourceIdea,
    });

    const data = { goal: "Another linked mission", sourceIdea, idempotencyKey: randomUUID() };
    const second = await api.post("/api/tasks", { data });
    expect(second.status()).toBe(201);
    const secondTask = await second.json();
    const replay = await api.post("/api/tasks", { data });
    expect(await replay.json()).toMatchObject({ taskId: secondTask.taskId, replayed: true });
    const invalid = await api.post("/api/tasks", { data: { goal: "Impossible source", sourceIdea: { ideaId: id, revision: 3 } } });
    expect(invalid.status()).toBe(400);
    expect(harness.built.tasks.list()).toHaveLength(2);

    await page.goto(`${harness.origin}/#/missions/${taskId}`);
    const source = main.getByRole("link", { name: "Source idea" });
    await expect(source.locator("..")).toContainText("Revision 1");
    await source.click();
    const currentIdea = main.getByRole("article", { name: draft.title });
    await expect(currentIdea).toContainText("New source goal");
    const linkedMissions = currentIdea.getByRole("region", { name: "Linked missions" });
    await expect(linkedMissions.getByRole("link")).toHaveCount(2);
    await linkedMissions.getByRole("link", { name: "Edited mission goal" }).click();
    await expect(source).toBeVisible();

  } finally {
    await api.dispose();
    await harness.close();
  }
});

test("aos creates an unstarted linked mission from the saved idea revision", async ({ context }) => {
  // `aos ideas create-task` requires --repo: an absolute path must be an entry of repoAllowlist.
  const repo = mkdtempSync(join(tmpdir(), "mission-ideas-cli-repo-"));
  const harness = await boot(4298, "mission-ideas-cli", { [A]: { provider: "fake" } }, undefined, config => {
    config.repoAllowlist = [repo];
  });
  const bin = fileURLToPath(new URL("../../cli/bin/aos.mjs", import.meta.url));
  const run = promisify(execFile);
  const aos = async (...args: string[]) => (await run(process.execPath, [bin, ...args], {
    env: { ...process.env, AGENT_PLANE_HOME: harness.home, AGENT_PLANE_WORKSPACE: "personal",
      AOS_API_URL: harness.origin, AOS_CREDENTIAL_FILE: undefined },
  })).stdout.trim();
  try {
    const ideaId = randomUUID();
    const goal = "Compare running now and overnight.";
    await aos("ideas", "add", "--id", ideaId, "--stage", "ready_to_plan", "--title", "Compare schedules",
      "--goal", goal, "--success", "Both estimates are visible.\n\n  Include the cost.",
      "--question", "What about weekends?", "--reference-url", "https://example.com/reference");
    const key = randomUUID();
    const create = ["ideas", "create-task", ideaId, "--repo", repo, "--idempotency-key", key];
    const { taskId } = JSON.parse(await aos(...create, "--json"));
    expect(await aos(...create)).toBe(taskId);
    const sourceIdea = { ideaId, revision: 1 };
    expect(JSON.parse(await aos("ideas", "tasks", ideaId, "--json"))).toEqual([{ taskId, goal, ...sourceIdea }]);

    const page = await harness.openApp(context);
    const main = page.getByRole("main");
    await page.goto(`${harness.origin}/#/missions/board/ideas/${ideaId}`);
    const linked = main.getByRole("region", { name: "Linked missions" });
    await expect(linked.getByRole("link", { name: goal, exact: true })).toHaveAttribute("href", `#/missions/${taskId}`);

    const revised = JSON.parse(await aos("ideas", "edit", ideaId, "--goal", "Compare different schedules.", "--json"));
    expect(revised.revision).toBe(2);
    await expect(aos(...create, "--json")).rejects.toMatchObject({
      code: 1, stdout: "", stderr: expect.stringContaining("HTTP 409: this idempotencyKey was used with different input"),
    });
    const detail = JSON.parse(await aos("task", "show", taskId, "--json"));
    expect(detail).toMatchObject({
      goal, sourceIdea, state: "CREATED", runs: [],
      envelope: { constraints: [
        "What success looks like: Both estimates are visible.",
        "Include the cost.",
        "Open question: What about weekends?",
        "Reference: https://example.com/reference",
      ] },
    });
    expect(await aos("task", "show", taskId)).toContain(`Source idea: ${ideaId} · Revision 1`);
    expect(JSON.parse(await aos("task", "routing", taskId, "--json"))).toEqual([]);
    expect(harness.built.tasks.list()).toHaveLength(1);

    await page.reload();
    await expect(linked.getByRole("link")).toHaveCount(1);
    await linked.getByRole("link", { name: goal, exact: true }).click();
    await expect(main.getByRole("link", { name: "Source idea" }).locator("..")).toContainText("Revision 1");
  } finally {
    await harness.close();
    rmSync(repo, { recursive: true, force: true });
  }
});
