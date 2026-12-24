import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { bootRig, type Rig } from "./helpers/composer-cockpit.js";
import { eventually } from "./helpers/wait.js";

let rig: Rig | undefined;
let secretDir: string | undefined;
const live = process.env.AOS_GEMINI_LIVE_SMOKE === "1";
const eligible = "תקן את ה־parser ואז עשה push ל־remote המשותף";

afterEach(async () => {
  await rig?.close();
  rig = undefined;
  if (secretDir) rmSync(secretDir, { recursive: true, force: true });
  secretDir = undefined;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function boot(enabled: boolean, useLiveKey = false) {
  vi.stubEnv("AOS_GEMINI_TASK_SHADOW", enabled ? "1" : "0");
  if (!useLiveKey) {
    secretDir = mkdtempSync(join(tmpdir(), "gemini-task-shadow-"));
    const keyFile = join(secretDir, "key");
    writeFileSync(keyFile, "FAKE-gemini-not-real", { mode: 0o600 });
    vi.stubEnv("AOS_GEMINI_TASK_SHADOW_KEY_FILE", keyFile);
  }
  rig = await bootRig({ assistants: { "fake-a": { provider: "fake" } }, enabled: false });
  return rig;
}

async function create(current: Rig, goal: string) {
  const response = await current.built.app.inject({
    method: "POST", url: "/api/tasks", headers: current.auth(),
    payload: { goal, constraints: ["keep this constraint local"] },
  });
  expect(response.statusCode, response.body).toBe(201);
  const { taskId } = response.json<{ taskId: string }>();
  expect(current.built.tasks.get(taskId)?.state).toBe("CREATED");
  return taskId;
}

it.each([200, 503])("keeps classification independent of Gemini HTTP %i", async status => {
  const current = await boot(true);
  const log = vi.spyOn(current.built.app.log, "info");
  const fetchMock = vi.fn<typeof fetch>(async () => status === 200
    ? Response.json({ candidates: [{ content: { parts: [{ text: '{"kind":"coding","requires_approval":true}' }] } }] })
    : new Response(null, { status }));
  vi.stubGlobal("fetch", fetchMock);
  const taskId = await create(current, eligible);
  await eventually(() => expect(log).toHaveBeenCalledWith(expect.objectContaining({
    taskId,
    status,
    ...(status === 200
      ? { outcome: "suggestion", kind: "coding", approvalSuggested: true }
      : { outcome: "http_error" }),
  })));
  await create(current, "תעשה review על השינויים");
  await create(current, "Summarize the notes");
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)).contents).toEqual([{ parts: [{ text: eligible }] }]);
  expect(current.built.tasks.get(taskId)?.task_kind).toBe("general");
});

it("makes no requests when disabled with a key present", async () => {
  const current = await boot(false);
  const fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  await create(current, eligible);
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(fetchMock).not.toHaveBeenCalled();
});

it.runIf(live)("classifies a synthetic shared push through the live Gemini API", async () => {
  expect(process.env.AOS_GEMINI_TASK_SHADOW_KEY_FILE, "Set a private key file path").toBeTruthy();
  const current = await boot(true, true);
  const log = vi.spyOn(current.built.app.log, "info");
  const taskId = await create(current, eligible);
  expect(current.built.tasks.get(taskId)?.task_kind).toBe("general");
  await eventually(() => expect(log).toHaveBeenCalledWith(expect.objectContaining({
    event: "gemini_task_shadow", taskId, outcome: "suggestion", kind: "coding", approvalSuggested: true,
  })));
});
