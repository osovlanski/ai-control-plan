/**
 * API 2.59 through the real route: the reply to an agent's question, and "always" for one run.
 * Fake provider, real server and Harness.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AssistantId } from "@agent-plane/core";
import { loadConfig } from "../src/config.js";
import { openDb, type Db } from "../src/db/index.js";
import { buildServer, type BuiltServer } from "../src/server.js";
import { credentialPath, readCredential } from "../src/auth/credential-file.js";

const A = "fake-a" as AssistantId;
let home: string, db: Db, built: BuiltServer, repo: string;
let headers: Record<string, string>;

async function bootPlane(single = true) {
  home = mkdtempSync(join(tmpdir(), "approval-reply-"));
  repo = join(home, "repo");
  mkdirSync(repo);
  writeFileSync(join(repo, "a.txt"), "a");
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
  for (const a of [["init", "-q"], ["add", "."], ["commit", "-q", "-m", "init"]]) execFileSync("git", ["-C", repo, ...a], { env });
  const config = loadConfig({ AGENT_PLANE_HOME: join(home, "plane") });
  config.assistants = { [A]: { provider: "fake" } } as typeof config.assistants;
  config.policy.approvalMode = "prompt-on-escalation";
  config.repoAllowlist = [repo];
  config.execution = { ...config.execution, harnessModes: { ...config.execution.harnessModes, single } };
  db = openDb(config.dbPath);
  built = buildServer({ config, db });
  built.registry.init();
  await built.registry.syncAll();
  headers = { authorization: `Bearer ${readCredential(credentialPath(config.dir)).secrets[0]!.secret}` };
}
afterEach(async () => {
  await built.orchestrator.shutdown();
  await built.app.close();
  db.close();
  rmSync(home, { recursive: true, force: true });
});

const post = (url: string, payload: object) => built.app.inject({ method: "POST", url, headers, payload });
async function start(goal: string) {
  const id = (await post("/api/tasks", { goal, repoPath: repo })).json().taskId as string;
  expect((await post(`/api/tasks/${id}/start`, { assistantId: A })).statusCode).toBeLessThan(300);
  return id;
}
const requests = (id: string) => (db.prepare(
  "SELECT e.payload FROM events e JOIN runs r ON r.id = e.run_id WHERE r.task_id = ? AND e.type = 'approval.requested' ORDER BY e.seq",
).all(id) as Array<{ payload: string }>).map(r => (JSON.parse(r.payload) as { requestId: string }).requestId);
/** The n-th thing a person was asked, once it is waiting. */
async function asked(id: string, n: number) {
  await expect.poll(async () => (await rows(id)).filter(a => a.state === "pending").length && requests(id).length >= n).toBeTruthy();
  return (await rows(id)).find(a => a.state === "pending")!;
}
type Row = { providerRequestId: string; state: string; answers: string[] | null; rememberable: string | null; remembered: boolean };
async function rows(id: string): Promise<Row[]> {
  const runs = db.prepare("SELECT id FROM runs WHERE task_id = ?").all(id) as Array<{ id: string }>;
  return (await Promise.all(runs.map(async r => (await built.app.inject({ url: `/api/sessions/${r.id}`, headers })).json().approvals as Row[] ?? []))).flat();
}
const input = (id: string, requestId: string, more: object) => post(`/api/tasks/${id}/input`, { kind: "approval", requestId, approved: true, ...more });
const messages = (id: string) => (db.prepare(
  "SELECT e.summary FROM events e JOIN runs r ON r.id = e.run_id WHERE r.task_id = ? AND e.type = 'message' ORDER BY e.seq",
).all(id) as Array<{ summary: string }>).map(m => m.summary);

describe("answering an agent's question", () => {
  beforeEach(() => bootPlane());

  it("delivers the chosen answers, stores them, and takes a repeat as the same answer", async () => {
    const id = await start("ask me [FAKE:QUESTION]");
    const ask = await asked(id, 1);
    expect(ask).toMatchObject({ rememberable: null, answers: null });
    const answers = ["Headroom helper", "Unit tests, Browser tests"];
    expect((await input(id, ask.providerRequestId, { answers })).statusCode).toBe(200);
    expect(await built.orchestrator.waitForSettled(id)).toBe("COMPLETED");
    expect(messages(id)).toContain("Your answers: Headroom helper | Unit tests, Browser tests");
    expect((await rows(id))[0]).toMatchObject({ state: "delivered", answers });
  });

  it("refuses a wrong count, a secret and a malformed reply, and leaves the question open", async () => {
    const id = await start("ask me [FAKE:QUESTION]");
    const { providerRequestId } = await asked(id, 1);
    expect((await input(id, providerRequestId, { answers: ["one"] })).statusCode).toBe(409);
    const secret = await input(id, providerRequestId, { answers: ["password: FAKE-pass-not-real", "x"] });
    expect(secret.statusCode).toBe(400);
    expect(secret.json().error).toMatch(/not sent/);
    for (const more of [{ answers: [] }, { answers: ["a", " "] }, { answers: "a" }, { answers: ["a", 1] }, { answers: ["a", "b"], approved: false }, { answers: ["a", "x".repeat(4_001)] }, { answers: ["a", "b"], remember: true }]) {
      expect((await input(id, providerRequestId, more)).statusCode, JSON.stringify(more).slice(0, 60)).toBe(400);
    }
    expect((await input(id, providerRequestId, { remember: true })).statusCode).toBe(409);
    expect((await rows(id))[0]).toMatchObject({ state: "pending", answers: null });
    expect((await post(`/api/tasks/${id}/input`, { kind: "approval", requestId: providerRequestId, approved: false })).statusCode).toBe(200); // Skip
    expect(await built.orchestrator.waitForSettled(id)).toBe("COMPLETED");
    expect(messages(id)).toContain("You did not answer the questions.");
  });

  it("takes no answers for an ordinary approval", async () => {
    const id = await start("[FAKE:BASH:npm test]");
    const { providerRequestId } = await asked(id, 1);
    expect((await input(id, providerRequestId, { answers: ["yes"] })).statusCode).toBe(409);
    await input(id, providerRequestId, {});
    await built.orchestrator.waitForSettled(id);
  });
});

/** API 2.81: the task itself says how each request was answered, so a finished chat needs no read of every session. */
describe("how it was answered, on the task", () => {
  beforeEach(() => bootPlane());
  const answersOf = async (id: string) => (await built.app.inject({ url: `/api/tasks/${id}`, headers })).json().approvalAnswers;

  it("says waiting, then the answer, who gave it and the reply", async () => {
    const id = await start("ask me [FAKE:QUESTION]");
    const { providerRequestId: requestId } = await asked(id, 1);
    expect(await answersOf(id)).toEqual([{ requestId, answer: "waiting" }]);
    await input(id, requestId, { answers: ["Headroom helper", "Unit tests"] });
    await built.orchestrator.waitForSettled(id);
    expect(await answersOf(id)).toEqual([{ requestId, answer: "approved", by: "user", at: expect.any(String), replies: ["Headroom helper", "Unit tests"] }]);
  });

  it("tells a denial from a request that the end of its run closed", async () => {
    const denied = await start("[FAKE:BASH:npm test]");
    const ask = await asked(denied, 1);
    await post(`/api/tasks/${denied}/input`, { kind: "approval", requestId: ask.providerRequestId, approved: false });
    await built.orchestrator.waitForSettled(denied);
    expect(await answersOf(denied)).toMatchObject([{ answer: "denied", by: "user" }]);
    const closed = await start("[FAKE:BASH:npm test]");
    await asked(closed, 1);
    await post(`/api/tasks/${closed}/cancel`, {});
    await expect.poll(async () => (await answersOf(closed))[0].answer).toBe("not-answered");
  });
});

describe("\"always\" for one run", () => {
  beforeEach(() => bootPlane());

  it("runs the same command again without asking, and asks for any other", async () => {
    const id = await start("[FAKE:BASH:npm test] [FAKE:BASH:npm test] [FAKE:BASH:npm run build]");
    const first = await asked(id, 1);
    expect(first).toMatchObject({ rememberable: "command", remembered: false });
    expect((await input(id, first.providerRequestId, { remember: true })).statusCode).toBe(200);
    const third = await asked(id, 3); // the second one was never put to a person
    const seen = requests(id);
    expect(third.providerRequestId).toBe(seen[2]);
    expect((await rows(id)).map(r => r.providerRequestId)).toEqual([seen[0], seen[2]]);
    expect((await rows(id))[0]!.remembered).toBe(true);
    const notes = db.prepare("SELECT payload FROM events WHERE type = 'phase' AND json_extract(payload, '$.note') = 'approval_remembered'").all() as Array<{ payload: string }>;
    expect(notes.map(n => (JSON.parse(n.payload) as { providerRequestId: string }).providerRequestId)).toEqual([seen[1]]);
    await input(id, third.providerRequestId, {});
    expect(await built.orchestrator.waitForSettled(id)).toBe("COMPLETED");
    expect((await rows(id))[0]!.remembered).toBe(false); // it ended with the run

    const next = await start("[FAKE:BASH:npm test]"); // the next mission in the same repository asks again
    await input(next, (await asked(next, 1)).providerRequestId, {});
    await built.orchestrator.waitForSettled(next);
  });

  it("covers edits in the worktree, and still asks for a dotfile", async () => {
    const id = await start("[FAKE:ASKEDIT:{cwd}/a.txt] [FAKE:ASKEDIT:{cwd}/b.txt] [FAKE:ASKEDIT:{cwd}/.git/config]");
    const first = await asked(id, 1);
    expect(first.rememberable).toBe("edits");
    await input(id, first.providerRequestId, { remember: true });
    const third = await asked(id, 3);
    expect(third).toMatchObject({ providerRequestId: requests(id)[2], rememberable: null });
    await input(id, third.providerRequestId, {});
    await built.orchestrator.waitForSettled(id);
  });

  it("asks again after it is taken back", async () => {
    const id = await start("[FAKE:BASH:npm test] [FAKE:BASH:npm run build] [FAKE:BASH:npm test]");
    const first = await asked(id, 1);
    await input(id, first.providerRequestId, { remember: true });
    const second = await asked(id, 2);
    const forget = (requestId: string) => post(`/api/tasks/${id}/input`, { kind: "approval.forget", requestId });
    expect((await forget(second.providerRequestId)).statusCode).toBe(409); // never given
    expect((await forget(first.providerRequestId)).statusCode).toBe(200);
    expect((await forget(first.providerRequestId)).statusCode).toBe(200);
    await input(id, second.providerRequestId, {});
    const third = await asked(id, 3);
    expect(third.providerRequestId).toBe(requests(id)[2]);
    await input(id, third.providerRequestId, {});
    await built.orchestrator.waitForSettled(id);
  });

  it("is refused where it is not offered: a command that hits a floor, and with a no", async () => {
    const id = await start("[FAKE:BASH:rm -rf ./dist]");
    const ask = await asked(id, 1);
    expect(ask.rememberable).toBeNull();
    expect((await input(id, ask.providerRequestId, { remember: true })).statusCode).toBe(409);
    expect((await input(id, ask.providerRequestId, { remember: true, approved: false })).statusCode).toBe(400);
    expect((await input(id, ask.providerRequestId, {})).statusCode).toBe(200);
    await built.orchestrator.waitForSettled(id);
  });
});

describe("a run without the Harness", () => {
  beforeEach(() => bootPlane(false));
  it("takes answers, and refuses to remember", async () => {
    const id = await start("[FAKE:QUESTION] [FAKE:BASH:npm test]".replace(" ", " do it "));
    await expect.poll(() => requests(id).length).toBe(1);
    expect((await input(id, requests(id)[0]!, { remember: true })).statusCode).toBe(409);
    expect((await input(id, requests(id)[0]!, {})).statusCode).toBe(200);
    await expect.poll(() => requests(id).length).toBe(2);
    expect((await input(id, requests(id)[1]!, { answers: ["a", "b"] })).statusCode).toBe(200);
    await built.orchestrator.waitForSettled(id);
    expect(messages(id)).toContain("Your answers: a | b");
  });
});
