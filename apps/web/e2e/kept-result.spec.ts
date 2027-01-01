/**
 * Two agents did the same mission and its owner kept the first result. The chat ends with that one,
 * although the other agent started, and answered, last.
 */
import { expect, test } from "@playwright/test";
import { A, B, boot, type Harness } from "./harness.js";

let h: Harness;
test.beforeEach(async () => { h = await boot(4293, "kept-result", { [A]: { provider: "fake" }, [B]: { provider: "fake" } }); });
test.afterEach(async () => { await h.close(); });

test("the chat ends with the result you kept", async ({ context }, info) => {
  const api = await h.privileged();
  const id = (await (await api.post("/api/tasks", { data: { goal: "Write the release note" } })).json()).taskId as string;
  expect((await api.post(`/api/tasks/${id}/parallel`, { data: { assistants: [A, B] } })).ok()).toBe(true);
  await h.waitForState(id, "WAITING_INPUT");
  const [first, last] = h.db.prepare("SELECT id FROM runs WHERE task_id = ? ORDER BY started_at, rowid").all(id) as [{ id: string }, { id: string }];
  const say = (run: string, text: string) => h.db.prepare("INSERT INTO events (run_id, seq, ts, type, summary, payload) VALUES (?, 1000, ?, 'message', ?, ?)")
    .run(run, new Date().toISOString(), text, JSON.stringify({ text }));
  say(first.id, "The note is short and names the two fixes.");
  say(last.id, "The note lists every commit.");
  expect((await api.post(`/api/tasks/${id}/comparison/resolve`, { data: { winnerRunId: first.id } })).ok()).toBe(true);

  const page = await h.openApp(context);
  await page.goto(`${h.origin}/#/shell/${id}`);
  const transcript = page.getByLabel("Mission transcript");
  await expect(transcript).toContainText("The note is short and names the two fixes.");
  await expect(transcript).not.toContainText("The note lists every commit.");
  await page.screenshot({ path: info.outputPath("kept-in-chat.png"), fullPage: true });
  await api.dispose();
});
