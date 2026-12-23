/**
 * The notifier's awaiting-approval link (`#/missions/<id>/approval`, docs/autopilot/notifier.md).
 *
 * It opens the mission page scrolled to, and focused on, the approval waiting now. The URL carries no
 * approval ID, no tool name and no action: the page reads the approval from the plane like any other
 * visit, and answering still takes a press on Approve or Deny in the signed-in session. A plain
 * `#/missions/<id>` link does not move focus. Fake provider, temporary credential and in-memory sink.
 */
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { pollOnce } from "../../notifier/src/notifier.js";
import { planeReader, readNotifierSecret } from "../../notifier/src/plane.js";
import { readState, writeState } from "../../notifier/src/state.js";
import { credentialFile, FakeSink } from "../../notifier/test/helpers.js";
import { boot, A, type Harness } from "./harness.js";

let h: Harness;
let credential: string;
test.beforeEach(async () => {
  h = await boot(4340, "approval-link", { [A]: { provider: "fake" } }, undefined, config => {
    credential = credentialFile(config.dir);
    config.policy.approvalMode = "prompt-on-escalation";
    config.execution = { harnessModes: { single: true } };
  });
});
test.afterEach(async () => { await h.close(); });

test("the approval link focuses the pending approval card and answers nothing", async ({ context }, info) => {
  const api = await h.privileged();
  const id = (await (await api.post("/api/tasks", { data: { goal: "Ship the changelog fix [FAKE:APPROVAL]" } })).json()).taskId as string;
  await api.post(`/api/tasks/${id}/start`, { data: { assistantId: A } });
  const durable = async () => (await (await api.get(`/api/tasks/${id}/events`)).json()) as Array<{
    type: string; payload: { requestId?: string };
  }>;
  const pendingId = async () => (await durable()).find(e => e.type === "approval.requested")?.payload.requestId;
  await expect.poll(pendingId).toBeTruthy();
  const requestId = await pendingId();

  // Exercise the actual tasks.read projection. Each poll starts from the last persisted delivery.
  const secret = () => readNotifierSecret(credential, h.clock.now()).secret;
  const plane = planeReader(h.origin, secret);
  const sink = new FakeSink("capture");
  const logs: string[] = [];
  const path = join(h.home, "notifier", "state.json");
  const poll = async () => {
    const state = readState(path);
    const result = await pollOnce({
      plane, sinks: [sink], state, webBaseUrl: h.origin, now: h.clock.now,
      notify: { needsYou: true, morningReport: false },
      persist: () => writeState(path, state), log: line => logs.push(line),
    });
    expect(result.failed).toEqual([]);
  };
  await poll();
  const pending = readState(path);
  expect(pending.sent[`task:${id}`]).toMatchObject({ rule: "awaiting-approval", sinks: ["capture"] });
  await poll();
  expect(sink.messages).toHaveLength(1);
  const link = sink.messages[0]!.link!;
  expect(link).toBe(`${h.origin}/#/missions/${id}/approval`);

  // Even with the real pending request ID, the notifier cannot answer on behalf of the owner.
  const data = { kind: "approval", requestId, approved: true };
  const input = `/api/tasks/${id}/input`;
  const denied = await api.post(input, { data, headers: { Authorization: `Bearer ${secret()}` } });
  expect(denied.status()).toBe(403);

  const answers: string[] = [];
  const page = await h.openApp(context);
  page.on("request", r => { if (r.method() === "POST" && r.url().endsWith("/input")) answers.push(r.url()); });

  // The plain mission link shows the card but leaves focus alone.
  await page.goto(`${h.origin}/#/missions/${id}`);
  const card = page.getByRole("group", { name: "Approval requested" });
  await expect(card).toBeVisible();
  await expect(card).not.toBeFocused();

  // The approval link, as the notifier sends it, lands on the card.
  await page.goto(link);
  // The card renders only once the task view has loaded, and the approval is read separately. Hold back one
  // read only the task view waits for, so the approval always arrives first and focus cannot depend on a race.
  await page.route(`**/api/tasks/${id}/checkpoints`, async route => {
    await new Promise(resolve => setTimeout(resolve, 1_000));
    await route.continue();
  });
  await page.reload();
  await expect(card).toBeVisible();
  await expect(card).toBeFocused();
  await expect(page.getByRole("button", { name: "Approve", exact: true })).not.toBeFocused();
  await expect(page.getByRole("heading", { name: id, exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath("approval-link-focused.png"), fullPage: true });

  // Nothing was answered by opening the link; the owner presses Approve.
  expect(answers).toEqual([]);
  await card.getByRole("button", { name: "Approve", exact: true }).click();
  await expect(card).toHaveCount(0);
  expect(answers).toHaveLength(1);
  await h.waitForState(id, "COMPLETED");
  expect((await api.post(input, { data })).status()).toBe(409);
  const events = await durable();
  expect(events.filter(e => e.type === "run.ended")).toHaveLength(1);
  await poll();
  expect(readState(path).sent).toEqual({});
  expect(sink.messages).toHaveLength(1);
  const notice = JSON.stringify([sink.messages, logs, pending]);
  expect(notice).not.toContain("Ship the changelog");
  expect(notice).not.toContain(secret());
  expect(JSON.stringify(events)).not.toContain(secret());

  // After the answer the same link opens the mission with no approval card and no error.
  await page.goto(link);
  // The card renders only once the task view has loaded, and the approval is read separately. Hold back one
  // read only the task view waits for, so the approval always arrives first and focus cannot depend on a race.
  await page.route(`**/api/tasks/${id}/checkpoints`, async route => {
    await new Promise(resolve => setTimeout(resolve, 1_000));
    await route.continue();
  });
  await page.reload();
  await expect(page.getByRole("heading", { name: id, exact: true })).toBeVisible();
  await expect(card).toHaveCount(0);
});
