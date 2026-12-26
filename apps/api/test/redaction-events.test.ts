/** What a run saves and what the API serves back hold no secret. Fake provider, real server and database. */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FakeAdapter } from "@agent-plane/adapters";
import type { AssistantId } from "@agent-plane/core";
import { credentialPath, readCredential } from "../src/auth/credential-file.js";
import { loadConfig } from "../src/config.js";
import { openDb, type Db } from "../src/db/index.js";
import { buildServer, type BuiltServer } from "../src/server.js";

const A = "fake-a" as AssistantId;
const VALUE = "FAKEvalue0not0real0FAKEvalue0not0real0";
let home: string, repo: string, db: Db, built: BuiltServer, headers: Record<string, string>;

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "redaction-events-"));
  repo = join(home, "repo");
  mkdirSync(repo);
  writeFileSync(join(repo, "a.txt"), "a");
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
  for (const args of [["init", "-q"], ["add", "."], ["commit", "-q", "-m", "init"]]) execFileSync("git", ["-C", repo, ...args], { env });
  const config = loadConfig({ AGENT_PLANE_HOME: join(home, "plane") });
  config.assistants = { [A]: { provider: "fake" } } as typeof config.assistants;
  config.policy.approvalMode = "prompt-on-escalation";
  config.repoAllowlist = [repo];
  db = openDb(config.dbPath);
  built = buildServer({ config, db });
  built.registry.init();
  await built.registry.syncAll();
  headers = { authorization: `Bearer ${readCredential(credentialPath(config.dir)).secrets[0]!.secret}` };
});
afterEach(async () => {
  vi.restoreAllMocks();
  await built.orchestrator.shutdown();
  await built.app.close();
  db.close();
  rmSync(home, { recursive: true, force: true });
});

it.each([
  ["a password in a URL", `git clone https://bot:${VALUE}@example.invalid/x.git`, "https://bot:[REDACTED]@example.invalid/x.git"],
  ["a GitHub token", `echo ghp_${VALUE}`, "echo [REDACTED]"],
  ["a variable in front of a command", `CI=1 API_TOKEN=${VALUE} npm test`, "CI=1 API_TOKEN=[REDACTED] npm test"],
])("%s in a command is not saved and not served", async (_name, command, shown) => {
  // The agent comes up with the command by itself. A goal is redacted earlier, so it cannot carry the value here.
  const start = FakeAdapter.prototype.start;
  vi.spyOn(FakeAdapter.prototype, "start").mockImplementation(function (this: FakeAdapter, run) {
    return start.call(this, { ...run, prompt: `[FAKE:BASH:${command}]` });
  });
  const post = (url: string, payload: object) => built.app.inject({ method: "POST", url, headers, payload });
  const created = await post("/api/tasks", { goal: "Look around", repoPath: repo });
  const id = created.json().taskId as string;
  expect((await post(`/api/tasks/${id}/start`, { assistantId: A })).statusCode).toBeLessThan(300);
  const asked = () => db.prepare("SELECT e.payload FROM events e JOIN runs r ON r.id = e.run_id WHERE r.task_id = ? AND e.type = 'approval.requested'").get(id) as { payload: string } | undefined;
  await expect.poll(asked).toBeTruthy();
  const { requestId } = JSON.parse(asked()!.payload) as { requestId: string };
  await post(`/api/tasks/${id}/input`, { kind: "approval", requestId, approved: true });
  await built.orchestrator.waitForSettled(id);

  const served = await built.app.inject({ url: `/api/tasks/${id}/events`, headers });
  expect(served.statusCode).toBe(200);
  expect(served.body).toContain(shown);
  expect(served.body).not.toContain(VALUE);
  const saved = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE '%VIRTUAL%'").all() as Array<{ name: string }>)
    .filter(({ name }) => JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all()).includes(VALUE));
  expect(saved.map((t) => t.name)).toEqual([]);
});
