/** The standing yes for main's own packages, through the real server and Harness with a fake provider. */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AssistantId } from "@agent-plane/core";
import { credentialPath, readCredential } from "../src/auth/credential-file.js";
import type * as InstallRule from "../src/modules/harness/install-rule.js";
import { loadConfig, type ResolvedConfig } from "../src/config.js";
import { openDb, type Db } from "../src/db/index.js";
import { buildServer, type BuiltServer } from "../src/server.js";

/** The real check, with a note of when it was done and what it said. */
const rule = vi.hoisted(() => ({ verdicts: [] as boolean[] }));
vi.mock("../src/modules/harness/install-rule.js", async (original) => {
  const real = await original<typeof InstallRule>();
  return { ...real, checkInstall: async (...args: Parameters<typeof real.checkInstall>) => { const v = await real.checkInstall(...args); rule.verdicts.push(v.approve); return v; } };
});

const INSTALL = "[FAKE:BASH:pnpm install --frozen-lockfile]";
const A = "fake-a" as AssistantId;
let home: string, db: Db, built: BuiltServer, repo: string, headers: Record<string, string>;
const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, ...args], { env, stdio: "pipe" });

async function boot(configure: (config: ResolvedConfig) => void = () => {}) {
  home = mkdtempSync(join(tmpdir(), "install-rule-run-"));
  const origin = join(home, "origin");
  repo = join(home, "repo");
  mkdirSync(origin);
  for (const [name, text] of [["package.json", "{}"], ["pnpm-lock.yaml", "x"], ["pnpm-workspace.yaml", "packages: []\n"]]) writeFileSync(join(origin, name!), text!);
  git(origin, "init", "-q", "-b", "main"); git(origin, "add", "."); git(origin, "commit", "-qm", "init");
  git(home, "clone", "-q", origin, repo);
  const config = loadConfig({ AGENT_PLANE_HOME: join(home, "plane") });
  config.assistants = { [A]: { provider: "fake" } } as typeof config.assistants;
  config.policy.approvalMode = "prompt-on-escalation";
  config.repoAllowlist = [repo];
  config.execution = { ...config.execution, harnessModes: { ...config.execution.harnessModes, single: true } };
  configure(config);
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
async function create(goal: string) { return (await post("/api/tasks", { goal, repoPath: repo })).json().taskId as string; }
async function start(goal: string) {
  const id = await create(goal);
  const res = await post(`/api/tasks/${id}/start`, { assistantId: A });
  expect(res.statusCode, res.body).toBeLessThan(300);
  return id;
}
const approvals = (id: string) => db.prepare(
  "SELECT a.provider_request_id AS requestId, a.state, a.decision, a.answered_by AS answeredBy FROM approvals a JOIN runs r ON r.id = a.session_id WHERE r.task_id = ? ORDER BY a.created_at, a.rowid",
).all(id) as Array<{ requestId: string; state: string; decision: string | null; answeredBy: string | null }>;
const notes = (id: string, note: string) => (db.prepare(
  "SELECT e.summary FROM events e JOIN runs r ON r.id = e.run_id WHERE r.task_id = ? AND json_extract(e.payload, '$.note') = ? ORDER BY e.seq",
).all(id, note) as Array<{ summary: string }>).map((e) => e.summary);
/** Waits until the n-th ask waits for a person, past the moment in which the rule looks at it. */
async function waits(id: string, n: number) {
  await expect.poll(() => approvals(id).length, { timeout: 10_000 }).toBe(n);
  await new Promise((r) => setTimeout(r, 1_000));
  expect(approvals(id)[n - 1]).toMatchObject({ state: "pending", decision: null });
  return approvals(id)[n - 1]!.requestId;
}
const approve = (id: string, requestId: string) => post(`/api/tasks/${id}/input`, { kind: "approval", requestId, approved: true });

describe("an install of main's own packages", () => {
  it("is approved by the rule, which is on record, and nothing after it is", async () => {
    await boot();
    const id = await start(`${INSTALL} [FAKE:BASH:pnpm test]`);
    const next = await waits(id, 2);
    expect(approvals(id)[0]).toMatchObject({ state: "delivered", decision: "approved", answeredBy: "rule:main-install" });
    expect(notes(id, "approval_by_rule")).toEqual([expect.stringMatching(/^approved without asking: the package files are the same as on main \([0-9a-f]{7}\)$/)]);
    await approve(id, next);
    expect(await built.orchestrator.waitForSettled(id)).toBe("COMPLETED");
  });

  it("asks, and says why, when main moved on to other packages", async () => {
    await boot();
    const id = await start(`[FAKE:BASH:pnpm test] ${INSTALL}`);
    const first = await waits(id, 1);
    writeFileSync(join(home, "origin", "pnpm-lock.yaml"), "newer");
    git(join(home, "origin"), "commit", "-qam", "newer");
    await approve(id, first);
    const install = await waits(id, 2);
    expect(notes(id, "approval_rule_asks")).toEqual(["the install needs your yes: pnpm-lock.yaml is not the same as on main"]);
    await approve(id, install);
    expect(await built.orchestrator.waitForSettled(id)).toBe("COMPLETED");
    expect(approvals(id)[1]!.answeredBy).not.toMatch(/^rule:/);
  });

  it.each([["would say yes", false], ["would ask", true]])("ends a run cancelled while the rule is still looking and %s", async (_name, moved) => {
    await boot();
    // Origin answers after three seconds, so the cancel lands in the middle of the check.
    git(repo, "config", "remote.origin.uploadpack", "sleep 3; git-upload-pack");
    const id = await create(INSTALL);
    rule.verdicts.length = 0;
    const started = post(`/api/tasks/${id}/start`, { assistantId: A });
    await expect.poll(() => approvals(id).length, { timeout: 15_000 }).toBe(1);
    if (moved) { writeFileSync(join(home, "origin", "pnpm-lock.yaml"), "newer"); git(join(home, "origin"), "commit", "-qam", "newer"); }
    expect(rule.verdicts).toEqual([]);
    await post(`/api/tasks/${id}/cancel`, {});
    await started;
    await expect.poll(() => rule.verdicts, { timeout: 10_000 }).toEqual([!moved]);
    expect(await built.orchestrator.waitForSettled(id)).toBe("CANCELLED");
    expect(db.prepare("SELECT session_state AS s FROM runs WHERE task_id = ?").all(id)).toEqual([{ s: "CANCELLED" }]);
    expect(approvals(id)[0]!.answeredBy ?? "").not.toMatch(/^rule:/);
    expect([...notes(id, "approval_by_rule"), ...notes(id, "approval_rule_asks")]).toEqual([]);
  });

  it("asks when the setting is off", async () => {
    await boot((config) => { config.policy.approveMainInstall = false; });
    const id = await start(INSTALL);
    await approve(id, await waits(id, 1));
    expect(await built.orchestrator.waitForSettled(id)).toBe("COMPLETED");
    expect(notes(id, "approval_by_rule")).toEqual([]);
  });

  it("asks for a task the autopilot owns", async () => {
    await boot();
    const id = await start(`[FAKE:BASH:pnpm test] ${INSTALL}`);
    const first = await waits(id, 1);
    await approve(id, first);
    built.autopilot.owns = () => true;
    await waits(id, 2);
    expect(notes(id, "approval_by_rule")).toEqual([]);
    await post(`/api/tasks/${id}/cancel`, {});
    await built.orchestrator.waitForSettled(id);
  });

  it("asks while the workspace is closed for new permissions", async () => {
    await boot();
    const id = await start(`[FAKE:BASH:pnpm test] ${INSTALL}`);
    const first = await waits(id, 1);
    await approve(id, first);
    built.orchestrator.scheduler!.blocked = (() => true) as never;
    await waits(id, 2);
    expect(notes(id, "approval_by_rule")).toEqual([]);
    await post(`/api/tasks/${id}/cancel`, {});
    await built.orchestrator.waitForSettled(id);
  });

  it("never turns a read-only run's no into a yes", async () => {
    await boot((config) => { config.policy.approvalMode = "read-only"; });
    const id = await start(INSTALL);
    await built.orchestrator.waitForSettled(id);
    expect(approvals(id)).toEqual([]);
    expect(notes(id, "approval_by_rule")).toEqual([]);
  });
});
