import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { A, boot } from "./harness.js";

test("Mission Ideas save, edit and move durable drafts without creating tasks", async ({ context, request }) => {
  const harness = await boot(4298, "mission-ideas", { [A]: { provider: "fake" } });
  try {
    const page = await harness.openApp(context);
    await page.setViewportSize({ width: 1440, height: 900 });
    const system = page.getByRole("navigation", { name: "System" });
    const main = page.getByRole("main");
    await system.getByRole("link", { name: "Missions", exact: true }).click();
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
    await create.getByLabel("What success looks like").fill("Both estimates are visible.");
    await create.getByLabel("Open question").fill("What about weekends?");
    await create.getByLabel("Reference link").fill("https://example.com/reference");
    await create.getByRole("button", { name: "Save idea" }).click();

    const idea = main.getByRole("region", { name: "Ideas", exact: true }).locator("summary").filter({ hasText: "Plan an overnight run" });
    await expect(idea).toBeVisible();
    await views.getByRole("link", { name: "Shell", exact: true }).click();
    await expect(goal).toHaveValue("Keep my unsent shell goal");
    await views.getByRole("link", { name: "Ideas", exact: true }).click();
    await page.reload();
    await idea.press("Space");
    await expect(idea.locator("..").locator(":scope > dl").getByText("What about weekends?")).toBeVisible();
    await expect(main.getByRole("link", { name: "Open reference" })).toHaveAttribute("href", "https://example.com/reference");

    await page.setViewportSize({ width: 390, height: 844 });
    await main.getByText("Preview mission", { exact: true }).click();
    const preview = main.getByRole("region", { name: "Mission preview" });
    await expect(preview).toContainText("Revision 1");
    await expect(preview).toContainText("Both estimates are visible");
    await expect(preview).toContainText("What about weekends?");
    expect(harness.built.tasks.list()).toHaveLength(0);

    await main.getByRole("button", { name: "Edit idea" }).click();
    const edit = main.getByRole("form", { name: "Edit idea" });
    await edit.getByLabel("Status").selectOption("ready_to_plan");
    await edit.getByRole("button", { name: "Save idea" }).click();
    await expect(main.getByRole("region", { name: "Ready to plan" })).toContainText("Plan an overnight run");
    const search = main.getByRole("searchbox", { name: "Search ideas" });
    const statusFilter = main.getByRole("combobox", { name: "Filter by status" });
    await search.fill("  WEEKENDS  ");
    await expect(main.getByRole("region", { name: "Ready to plan" })).toContainText("Plan an overnight run");
    await statusFilter.selectOption("idea");
    await expect(main.getByRole("status").filter({ hasText: "No matching ideas." })).toBeVisible();
    await expect(main.getByRole("region", { name: "Ready to plan" })).toHaveCount(0);
    await statusFilter.selectOption("ready_to_plan");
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
