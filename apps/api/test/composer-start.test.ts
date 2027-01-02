/**
 * M2 Composer S5: `POST /api/tasks/:id/start` confirms a composition (plans/m2-composer.md §2
 * stage 6). With the composer on, start re-runs the pipeline with the preview's overrides, answers
 * 409 on drift, persists the revision once the worktree identity exists, binds the run, and builds
 * the ExecutionRequest's approval mode and caps from the revision. With no revision possible it
 * starts route-only with an attempt row saying why (Q3), or 422 with `composer.requireRevision`.
 */
import { execFile, execFileSync } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSpec, CompositionDecision, ExecutionPolicy, ModelRecommendation } from "@agent-plane/core";
import { credentialPath, readCredential } from "../src/auth/credential-file.js";
import { assembleBundle, fileDigest, type BundleRequest } from "../src/bundle-contract.js";
import { validateAgentSpec, validateCompositionDecision } from "../src/composition-contract.js";
import { loadConfig, type ResolvedConfig } from "../src/config.js";
import { openDb, type Db } from "../src/db/index.js";
import { BundledComposition } from "../src/modules/bundle-request.js";
import { composedExecutionPolicy } from "../src/modules/harness/control-plane-bridge.js";
import type { PreviewResponse } from "../src/modules/composer/service.js";
import { computeSnapshotDigest, REGISTRY_VERSION_HEADER, type RegistryAsset } from "../src/registry-contract.js";
import { createTaskWorktree } from "../src/repo/git.js";
import { buildServer, type BuiltServer } from "../src/server.js";
import type * as RouterModule from "../src/modules/router.js";

/**
 * K13 in applied mode needs a week of cohort telemetry; the D2 precedence matrix only needs its
 * outcome. When `k13.selector` is set, every routing explanation carries an applied commitment of
 * that selector for the chosen assistant, exactly the shape `explainRoute` writes once every gate
 * passes. Unset (every other test), routing is untouched.
 */
const k13 = vi.hoisted(() => ({ selector: undefined as string | undefined }));
vi.mock("../src/modules/router.js", async (importOriginal) => {
  const real = await importOriginal<typeof RouterModule>();
  return {
    ...real,
    explainRoute: (...args: Parameters<typeof real.explainRoute>) => {
      const explanation = real.explainRoute(...args);
      if (!k13.selector || !explanation.chosen) return explanation;
      const label = `${explanation.chosen}/${k13.selector}`;
      const base = explanation.modelRecommendation ?? ({ schemaVersion: 2, candidates: [], missingEvidence: [], reason: "test", activation: { active: true, gates: [] } } as unknown as ModelRecommendation);
      return { ...explanation, modelRecommendation: { ...base, mode: "applied", recommended: label, applied: { assistantId: explanation.chosen, selector: k13.selector, label } } };
    },
  };
});

const TOKEN = "FAKE-cockpit-registry-token-not-real-s5";
const HOST = "fake-host-s5.example";
const digestOf = (text: string) => fileDigest(text);

// ---- a loopback stand-in for Cockpit's registry and bundle routes -----------

interface FakeSkill { body: string; tags: string[]; assistants: string[]; enabled?: boolean }
interface FakeCockpit {
  url: string;
  skills: Map<string, FakeSkill>;
  agents: string[];
  fragments: Map<string, string>;
  /** Fragment name → the free-text reason Cockpit gives for excluding it. */
  excludeFragments: Map<string, string>;
  requests: Array<{ method?: string; url?: string; body: string }>;
  close(): Promise<void>;
}

function assetsOf(c: FakeCockpit): RegistryAsset[] {
  const skills = [...c.skills].map(([id, s]): RegistryAsset => ({
    id, digest: digestOf(s.body), kind: "skill", nativeKind: "claude-skills", name: id.split(":")[1]!, description: "a skill",
    tags: [...s.tags].sort(), targets: ["claude"], compatibility: { assistants: [...s.assistants].sort() },
    requirements: { secretRefs: [] }, conflicts: [], lineage: { origin: "library" }, enabled: s.enabled ?? true,
    installedAt: "2026-10-01T09:00:00.000Z",
  }));
  const agents = c.agents.map((id): RegistryAsset => ({
    id, digest: digestOf(id), kind: "agent", nativeKind: "claude-agents", name: id, description: "an agent",
    tags: ["coding"], targets: ["claude"], compatibility: { assistants: ["claude"] },
    requirements: { secretRefs: [] }, conflicts: [], lineage: { origin: "manual" }, enabled: true, installedAt: "2026-10-01T09:00:00.000Z",
  }));
  return [...skills, ...agents].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function render(c: FakeCockpit, request: BundleRequest): { status: number; body: unknown } {
  for (const pin of request.skills) {
    const skill = c.skills.get(pin.id);
    if (!skill || digestOf(skill.body) !== pin.digest) return { status: 404, body: { error: { code: "not_found", message: "skill not installed at that digest" } } };
  }
  if (request.memoryBundles.length) return { status: 404, body: { error: { code: "not_found", message: "no memory store" } } };
  for (const name of request.fragments) if (!c.fragments.has(name)) return { status: 404, body: { error: { code: "not_found", message: "unknown fragment" } } };
  const included: Parameters<typeof assembleBundle>[0]["included"] = [];
  const excluded: Parameters<typeof assembleBundle>[0]["excluded"] = [];
  const sections: string[] = [];
  for (const name of request.fragments) {
    const reason = c.excludeFragments.get(name);
    if (reason !== undefined) { excluded.push({ kind: "fragment", ref: name, reason }); continue; }
    sections.push(c.fragments.get(name)!);
    included.push({ kind: "fragment", ref: name, digest: digestOf(c.fragments.get(name)!), reason: "requested by the composition" });
  }
  const rendered = [{ relPath: request.harness === "codex" ? "AGENTS.md" : "CLAUDE.md", content: sections.join("\n\n") || "# Project context" }];
  for (const pin of request.skills) {
    const relPath = `.claude/skills/${pin.id.split(":")[1]}/SKILL.md`;
    rendered.push({ relPath, content: c.skills.get(pin.id)!.body });
    included.push({ kind: "skill", ref: pin.id, digest: pin.digest, relPath, reason: "selected by the composition" });
  }
  return { status: 200, body: assembleBundle({ request, rendered, compiler: { name: "fake-cockpit", version: "1.0.0" }, included, excluded }) };
}

async function fakeCockpit(): Promise<FakeCockpit> {
  const state: FakeCockpit = {
    url: "", skills: new Map(), agents: [], fragments: new Map(), excludeFragments: new Map(), requests: [], close: async () => {},
  };
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = "";
    req.on("data", (chunk: Buffer) => { body += chunk.toString("utf8"); });
    req.on("end", () => {
      state.requests.push({ method: req.method, url: req.url, body });
      const send = (status: number, payload: unknown, headers: Record<string, string> = {}) => {
        res.writeHead(status, { "content-type": "application/json", ...headers });
        res.end(JSON.stringify(payload));
      };
      if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { error: { code: "unauthenticated", message: "no" } });
      if (req.method === "GET" && req.url === "/api/v1/registry/assets") {
        const assets = assetsOf(state);
        return send(200, { schemaVersion: "1.0", snapshotDigest: computeSnapshotDigest(assets), assets }, { [REGISTRY_VERSION_HEADER]: "1.0" });
      }
      if (req.method === "POST" && req.url === "/api/v1/registry/bundle") {
        const out = render(state, JSON.parse(body) as BundleRequest);
        return send(out.status, out.body);
      }
      return send(404, { error: { code: "not_found", message: "no route" } });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  state.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  state.close = () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });
  return state;
}

// ---- fixtures --------------------------------------------------------------

const TS_REVIEW = "claude-skills:ts-review";

let root: string;
let home: string;
let plane: string;
let repo: string;
let cockpit: FakeCockpit;
let db: Db;
let built: BuiltServer | undefined;
let configDir: string;

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
function git(args: string[]): string {
  return execFileSync("git", ["-C", repo, ...args], { env: GIT_ENV }).toString("utf8").trim();
}
function commit(file: string, content: string) {
  writeFileSync(join(repo, file), content);
  git(["add", "."]);
  git(["commit", "-q", "-m", `edit ${file}`]);
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "composer-start-"));
  home = join(root, "home");
  plane = join(root, "plane");
  repo = join(root, "repo");
  mkdirSync(join(home, ".cockpit"), { recursive: true });
  mkdirSync(plane);
  mkdirSync(repo);
  writeFileSync(join(home, ".cockpit", "registry-token"), `${TOKEN}\n`, { mode: 0o600 });
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "x", devDependencies: { typescript: "^5.9.0" } }));
  writeFileSync(join(repo, "tsconfig.json"), "{}\n");
  git(["init", "-q"]);
  git(["add", "."]);
  git(["commit", "-q", "-m", "init"]);

  cockpit = await fakeCockpit();
  cockpit.skills.set(TS_REVIEW, { body: "---\nname: ts-review\n---\nReview TypeScript.\n", tags: ["coding", "typescript"], assistants: ["claude", "codex"] });
  cockpit.fragments.set("typescript-style", "Use strict TypeScript.");
});

afterEach(async () => {
  k13.selector = undefined;
  await built?.app.close();
  built = undefined;
  db?.close();
  await cockpit.close();
  rmSync(root, { recursive: true, force: true });
});

interface Setup {
  enabled?: boolean;
  enforce?: boolean;
  harness?: boolean;
  requireRevision?: boolean;
  assistants?: ResolvedConfig["assistants"];
  approvalMode?: ResolvedConfig["policy"]["approvalMode"];
  budget?: ResolvedConfig["composer"]["policy"]["budget"];
}

async function boot(setup: Setup = {}): Promise<BuiltServer> {
  const config = loadConfig({ AGENT_PLANE_HOME: plane });
  config.assistants = setup.assistants ?? { "fake-claude": { provider: "fake" } };
  config.repoAllowlist = [repo];
  config.policy.approvalMode = setup.approvalMode ?? "auto-approve";
  if (setup.enforce) config.accounts = { enforce: true, defaultLimit: null, maxInheritedKeys: 3,
    groups: { acct: { provider: "fake", limit: 1, members: [{ assistant: "fake-claude" as never, runAs: "plane" }] } } };
  config.execution.harnessModes.single = setup.harness ?? true;
  config.registry.cockpit = { enabled: true, baseUrl: cockpit.url, tokenPath: join(home, ".cockpit", "registry-token"), maxCacheAgeHours: 48 };
  config.composer.enabled = setup.enabled ?? true;
  config.composer.requireRevision = setup.requireRevision ?? false;
  config.composer.assets.allowlist = [{ id: TS_REVIEW, digest: digestOf(cockpit.skills.get(TS_REVIEW)!.body) }];
  config.composer.context.fragments.default = ["typescript-style"];
  config.composer.policy.permitAmbient = true;
  config.composer.policy.budget = setup.budget ?? {};
  configDir = config.dir;
  db = openDb(config.dbPath);
  built = buildServer({ config, db, composerHostname: HOST });
  built.registry.init();
  await built.registry.syncAll();
  await built.app.ready();
  return built;
}

const auth = () => ({ authorization: `Bearer ${readCredential(credentialPath(configDir)).secrets[0]!.secret}` });
const count = (table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
const renders = () => cockpit.requests.filter((r) => r.url === "/api/v1/registry/bundle").length;

function task(goal: string, withRepo = true): string {
  return built!.tasks.create({ goal, ...(withRepo ? { repoPath: repo } : {}) }).taskId;
}

type ComposeBody = PreviewResponse & { error?: string; reason?: string };
async function compose(taskId: string, body: unknown = {}) {
  const res = await built!.app.inject({ method: "POST", url: `/api/tasks/${taskId}/compose`, headers: auth(), payload: body as object });
  return { status: res.statusCode, body: res.json() as ComposeBody };
}

interface StartBody {
  runId?: string;
  assistantId?: string;
  explanation?: { chosen?: string };
  composition?: { attemptId: string; outcome: string; reason: string | null; compositionDigest: string | null; compositionRevisionId: string | null } | null;
  error?: string;
  reason?: string;
  preview?: ComposeBody;
}
async function start(taskId: string, body: unknown = {}) {
  const res = await built!.app.inject({ method: "POST", url: `/api/tasks/${taskId}/start`, headers: auth(), payload: body as object });
  return { status: res.statusCode, body: res.json() as StartBody, raw: res.body };
}

describe("direct cooldown after routing", () => {
  const assistantId = "fake-claude" as const;
  const pair = { "fake-claude": { provider: "fake" }, "fake-other": { provider: "fake" } } as ResolvedConfig["assistants"];
  function coolBeforeEntry(server: BuiltServer) {
    const launch = server.orchestrator.startTask.bind(server.orchestrator);
    vi.spyOn(server.orchestrator, "startTask").mockImplementationOnce((...args) => {
      server.cooldowns.penalize(args[1], "failure", "another task failed");
      return launch(...args);
    });
  }
  const dropped = () => db.prepare("SELECT state, exit_proof, reason FROM execution_attempts").all();
  it.each([false, true])("holds a named, read-only start after a wake (enforce=%s)", async (enforce) => {
    const server = await boot({ enforce, assistants: { "fake-claude": { provider: "fake", options: { models: [{ id: "fake-big" }, { id: "fake-small" }] } }, "fake-other": { provider: "fake" } } });
    const id = task("Explain the code");
    const launches = server.registry.list().map(a => vi.spyOn(server.registry.adapter(a.id as never), "start"));
    coolBeforeEntry(server);
    const response = await start(id, { assistantId, overrides: { harness_model: { model: "fake-big" }, policy: { permission: "read-only" } } });
    expect(response.status, response.raw).toBeLessThan(300);
    await expect.poll(() => server.tasks.get(id)?.state).toMatch(/^WAITING_(INPUT|RESOURCE)$/);
    await server.scheduler.tick();
    await server.orchestrator.waitForSettled(id);
    expect(server.tasks.get(id)?.state).toBe("WAITING_INPUT");
    expect(db.prepare("SELECT pause_kind FROM tasks WHERE id=?").get(id)).toEqual({ pause_kind: "intervention_required" });
    expect(executionRequest(id).policy.approval.mode).toBe("read-only");
    expect(dropped()).toEqual([{ state: "dropped", exit_proof: "never_entered", reason: "provider entry refused: quota_exhausted" }]);
    // The Harness records a session before entry. Only the original, read-only session may exist.
    expect(db.prepare("SELECT assistant_id FROM runs").all()).toEqual([{ assistant_id: assistantId }]);
    for (const launch of launches) expect(launch).not.toHaveBeenCalled();
    const detail = await server.app.inject({ method: "GET", url: `/api/tasks/${id}`, headers: auth() });
    expect(detail.json().retryStart).toBe(true);
    await expect(server.orchestrator.handoff(id)).rejects.toThrow("saved choices");
    server.cooldowns.clear(assistantId as never);
    const retry = await start(id);
    expect(retry.status, retry.raw).toBe(200);
    expect(await server.orchestrator.waitForSettled(id)).toBe("COMPLETED");
    const calls = launches.flatMap(launch => launch.mock.calls);
    expect(calls).toHaveLength(1);
    expect(calls[0]![0].permissionPolicy.mode).toBe("read-only");
    expect(calls[0]![0].model?.id).toBe("fake-big");
    expect(db.prepare("SELECT DISTINCT assistant_id FROM runs").pluck().all()).toEqual([assistantId]);
  });

  it("retries a confirmed digest after another run and a quota reading change", async () => {
    const s = await boot({ assistants: pair });
    const id = task("Explain the code");
    const overrides = { policy: { permission: "read-only" } };
    const preview = await compose(id, { overrides });
    const confirm = { assistantId, compositionDigest: preview.body.compositionDigest };
    expect(confirm.compositionDigest).toBeTruthy();
    coolBeforeEntry(s);
    const first = await start(id, { confirm, overrides });
    expect(first.status, first.raw).toBe(200);
    await expect.poll(() => s.tasks.get(id)?.state).toBe("WAITING_INPUT");
    s.cooldowns.clear(assistantId);
    const another = task("Explain the parser");
    expect((await start(another, { assistantId })).status).toBe(200);
    expect(await s.orchestrator.waitForSettled(another)).toBe("COMPLETED");
    db.prepare("INSERT INTO quota_snapshots(assistant_id,window,used_percent,source,observed_at) VALUES (?, '5h', 41, 'runtime-probe', ?)").run(assistantId, new Date().toISOString());
    expect((await compose(id, { overrides })).body.compositionDigest).not.toBe(confirm.compositionDigest);
    const retry = await start(id);
    expect(retry.status, retry.body.error).toBe(200);
    expect(await s.orchestrator.waitForSettled(id)).toBe("COMPLETED");
    expect(db.prepare("SELECT assistant_id FROM execution_attempts WHERE task_id=? AND entered_at IS NOT NULL").pluck().all(id)).toEqual([assistantId]);
    expect(db.prepare("SELECT DISTINCT json_extract(policy, '$.approval.mode') FROM execution_requests WHERE task_id=?").pluck().all(id)).toEqual(["read-only"]);
  });

  it("names the saved model if it disappears before Try again and starts nothing", async () => {
    const s = await boot({ assistants: { "fake-claude": { provider: "fake", options: { models: [{ id: "fake-big" }, { id: "fake-small" }] } } } });
    const id = task("Explain the code");
    const preview = await compose(id);
    expect(preview.body.specDraft!.model.primary.id).toBe("fake-big");
    coolBeforeEntry(s);
    await start(id, { confirm: { assistantId, compositionDigest: preview.body.compositionDigest } });
    await expect.poll(() => s.tasks.get(id)?.state).toBe("WAITING_INPUT");
    s.cooldowns.clear(assistantId);
    const manifest = s.registry.manifest(assistantId)!;
    manifest.core.models = manifest.core.models.filter(m => m.id !== "fake-big");
    db.prepare("UPDATE assistants SET manifest = ? WHERE id = ?").run(JSON.stringify(manifest), assistantId);
    const retry = await start(id);
    expect(retry.status, retry.raw).toBe(409);
    expect(retry.body.error).toContain("fake-big");
    expect(s.tasks.get(id)?.state).toBe("WAITING_INPUT");
    expect(db.prepare("SELECT 1 FROM execution_attempts WHERE entered_at IS NOT NULL").get()).toBeUndefined();
  });

  it("hands a held start only to a named assistant with the saved permission and budget", async () => {
    const budget = { maxTokens: 5000 };
    const s = await boot({ assistants: pair, budget });
    const id = task("Explain the code");
    coolBeforeEntry(s);
    expect((await start(id, { assistantId, overrides: { policy: { permission: "read-only" } } })).status).toBe(200);
    await expect.poll(() => s.tasks.get(id)?.state).toBe("WAITING_INPUT");
    budget.maxTokens = 9000;
    const move = (to?: string) => s.app.inject({ method: "POST", url: `/api/tasks/${id}/handoff`, headers: auth(), payload: { to } });
    expect((await move()).statusCode).toBe(409);
    const response = await move("fake-other");
    expect(response.statusCode, response.body).toBe(200);
    expect(await s.orchestrator.waitForSettled(id)).toBe("COMPLETED");
    expect(db.prepare("SELECT assistant_id FROM execution_attempts WHERE entered_at IS NOT NULL").pluck().all()).toEqual(["fake-other"]);
    expect(db.prepare("SELECT DISTINCT json_extract(policy, '$.approval.mode') FROM execution_requests").pluck().all()).toEqual(["read-only"]);
    expect(db.prepare("SELECT DISTINCT json_extract(policy, '$.budget.maxTokens') FROM execution_requests").pluck().all()).toEqual([5000]);
  });

  it("retries a held legacy start on the named assistant even when another ranks first", async () => {
    const s = await boot({ harness: false, enabled: false, assistants: pair });
    const id = task("Explain the code");
    coolBeforeEntry(s);
    const chosen = "fake-other";
    expect((await start(id, { assistantId: chosen })).status).toBe(202);
    expect(s.tasks.get(id)?.state).toBe("WAITING_INPUT");
    s.cooldowns.clear(chosen as never);
    expect((await start(id)).status).toBe(200);
    expect(await s.orchestrator.waitForSettled(id)).toBe("COMPLETED");
    expect(db.prepare("SELECT assistant_id FROM runs").pluck().all()).toEqual([chosen]);
  });

  it.each(["assistant", "model"])("reparks a stored %s pin and wakes it on its owner", async pin => {
    const s = await boot({ assistants: pair });
    const overrides = pin === "assistant" ? { assistantId: assistantId as never } : { model: "fake-1" };
    const id = s.tasks.create({ goal: "Explain the code", repoPath: repo, overrides }).taskId;
    const other = vi.spyOn(s.registry.adapter("fake-other" as never), "start");
    const owner = vi.spyOn(s.registry.adapter(assistantId as never), "start");
    coolBeforeEntry(s);
    const res = await start(id);
    expect(res.body.assistantId, res.raw).toBe(assistantId);
    await expect.poll(() => s.tasks.get(id)?.state).toMatch(/^WAITING_/);
    expect(s.tasks.get(id)?.state).toBe("WAITING_RESOURCE");
    await s.scheduler.tick();
    expect(other).not.toHaveBeenCalled();
    s.cooldowns.clear(assistantId as never);
    await s.scheduler.runNow(id);
    expect(await s.orchestrator.waitForSettled(id)).toBe("COMPLETED");
    expect(owner).toHaveBeenCalledTimes(1);
    expect(other).not.toHaveBeenCalled();
  });

  it.each(["automatic", "named", "alone"])("web digest at entry keeps %s routing", async choice => {
    const budget = { maxTokens: 5000 };
    const s = await boot({ approvalMode: "read-only", budget, ...(choice === "alone" ? {} : { assistants: pair }) });
    const id = task("Explain the code");
    const named = choice === "named" ? { assistantId } : {};
    const preview = await compose(id, choice === "named" ? { overrides: { harness_model: named } } : {});
    expect(preview.body.compositionDigest).toBeTruthy();
    coolBeforeEntry(s);
    const res = await start(id, { ...named, compositionDigest: preview.body.compositionDigest });
    expect(res.status, res.raw).toBe(200);
    await expect.poll(() => s.tasks.get(id)?.state).toMatch(/^WAITING_/);
    budget.maxTokens = 9000; // A new composition may not spend more than the preview allowed.
    await s.scheduler.tick();
    if (choice === "automatic") {
      expect(await s.orchestrator.waitForSettled(id)).toBe("COMPLETED");
      expect(db.prepare("SELECT assistant_id FROM execution_attempts WHERE entered_at IS NOT NULL").pluck().all()).toEqual(["fake-other"]);
      expect(db.prepare("SELECT DISTINCT json_extract(policy, '$.approval.mode') FROM execution_requests").pluck().all()).toEqual(["read-only"]);
      expect(db.prepare("SELECT DISTINCT json_extract(policy, '$.budget.maxTokens') FROM execution_requests").pluck().all()).toEqual([5000]);
    } else {
      expect(s.tasks.get(id)?.state).toBe(choice === "named" ? "WAITING_INPUT" : "WAITING_RESOURCE");
      expect(db.prepare("SELECT 1 FROM execution_attempts WHERE entered_at IS NOT NULL").get()).toBeUndefined();
    }
  });

  describe.each(["compare", "race"])("legacy %s", mode => {
    it("settles when the account rejects one candidate and cooldown rejects the other", async () => {
      const s = await boot({ harness: false, enabled: false, assistants: pair, enforce: true });
      const id = task("Explain the code");
      s.cooldowns.penalize("fake-other" as never, "failure", "cooldown");
      const res = await s.app.inject({ method: "POST", url: `/api/tasks/${id}/parallel`, headers: auth(), payload: { mode, assistants: Object.keys(pair) } });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().runs).toEqual([]);
      expect(s.tasks.get(id)?.state).not.toBe("RUNNING");
      expect(db.prepare("SELECT 1 FROM runs").get()).toBeUndefined();
    });

    it.each(["first", "second", "both"])("refuses only the %s cooled candidate(s)", async cooled => {
      const s = await boot({ harness: false, enabled: false, assistants: pair });
      const id = task("Explain the code");
      const assistants = Object.keys(pair);
      const keep = assistants.filter((a, i) => {
        if (cooled !== "both" && i !== (cooled === "first" ? 0 : 1)) return true;
        s.cooldowns.penalize(a as never, "failure", "cooldown");
        return false;
      });
      const result = await s.app.inject({ method: "POST", url: `/api/tasks/${id}/parallel`, headers: auth(), payload: { mode, assistants } });
      if (keep.length) {
        expect(result.statusCode, result.body).toBe(200);
        expect(result.json<{ runs: { assistantId: string }[] }>().runs.map(r => r.assistantId)).toEqual(keep);
      } else {
        expect(result.statusCode).toBe(409);
        expect(s.tasks.get(id)?.state).not.toBe("RUNNING");
      }
      await s.orchestrator.waitForSettled(id);
      expect(db.prepare("SELECT assistant_id FROM runs").pluck().all()).toEqual(keep);
    });
  });

  it("waits when a legacy failover destination loses quota at entry", async () => {
    const s = await boot({ harness: false, enabled: false, assistants: pair });
    const id = task("Explain the code [FAKE:LIMIT]");
    const launch = s.orchestrator.startTask.bind(s.orchestrator);
    vi.spyOn(s.orchestrator, "startTask").mockImplementation((...args) => {
      if (args[1] !== assistantId) s.cooldowns.penalize(args[1], "failure", "cooldown");
      return launch(...args);
    });
    expect((await start(id, { assistantId })).status).toBe(200);
    await expect.poll(() => s.tasks.get(id)?.state).toMatch(/^WAITING_/);
    expect(s.tasks.get(id)?.state).toBe("WAITING_RESOURCE");
    expect(db.prepare("SELECT assistant_id FROM runs").pluck().all()).toEqual([assistantId]);
  });

  it("waits on a legacy start and continues once after cooldown", async () => {
    const server = await boot({ harness: false, enabled: false });
    const id = task("Explain the code");
    coolBeforeEntry(server);
    const response = await start(id);
    expect([response.status, server.tasks.get(id)?.state]).toEqual([202, "WAITING_RESOURCE"]);
    expect(count("runs")).toBe(0);
    expect(dropped()).toEqual([{ state: "dropped", exit_proof: "never_entered", reason: "provider entry refused: quota_exhausted" }]);
    server.cooldowns.clear(assistantId as never);
    await server.scheduler.runNow(id);
    await server.orchestrator.waitForSettled(id);
    expect(server.tasks.get(id)?.state).toBe("COMPLETED");
    expect(count("runs")).toBe(1);
  });
});

function attempts(taskId: string) {
  return db.prepare("SELECT id, origin, routing_decision_id, composition_digest, inputs_digest, outcome, reason, composition_revision_id FROM composition_attempts WHERE task_id = ? ORDER BY rowid").all(taskId) as Array<{
    id: string; origin: string; routing_decision_id: number | null; composition_digest: string | null; inputs_digest: string | null;
    outcome: string; reason: string | null; composition_revision_id: string | null;
  }>;
}

interface StoredRequest { id: string; composition_revision_id: string | null; routing_decision_ref: string; policy: ExecutionPolicy; repository_id: string | null; worktree_id: string | null }
function executionRequest(taskId: string): StoredRequest {
  const row = db.prepare("SELECT id, composition_revision_id, routing_decision_ref, policy, repository_id, worktree_id FROM execution_requests WHERE task_id = ?").get(taskId) as Omit<StoredRequest, "policy"> & { policy: string };
  return { ...row, policy: JSON.parse(row.policy) as ExecutionPolicy };
}
const runRow = (runId: string) => db.prepare("SELECT task_id, composition_revision_id, execution_request_id FROM runs WHERE id = ?").get(runId) as { task_id: string; composition_revision_id: string | null; execution_request_id: string };
async function history(taskId: string) {
  return (await built!.app.inject({ method: "GET", url: `/api/tasks/${taskId}/composition`, headers: auth() })).json() as {
    revisions: Array<{ compositionRevisionId: string; spec: AgentSpec; decision: CompositionDecision }>;
    attempts: Array<{ id: string; origin: string; outcome: string; compositionRevisionId: string | null; compositionDigest: string | null; inputsDigest: string | null; routingDecisionId: number | null }>;
  };
}
const stage = (decision: { stages: Array<{ stage: string }> }, name: string) => decision.stages.find((s) => s.stage === name) as CompositionDecision["stages"][number];

// ---- tests -------------------------------------------------------------------

describe("POST /api/tasks/:id/start with composer.enabled false", () => {
  it("answers exactly as before: no composition key, no Cockpit request, no attempt, today's ExecutionRequest policy", async () => {
    await boot({ enabled: false });
    const id = task("Add a typed helper to the parser module");
    // The S5 body fields mean nothing with the composer off; they are ignored, as any unknown key always was.
    const res = await start(id, { compositionDigest: `sha256:${"a".repeat(64)}`, overrides: { policy: { permission: "read-only" } } });
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(["assistantId", "explanation", "runId", "startedAt", "state", "taskId"]);
    expect(await built!.orchestrator.waitForSettled(id)).toBe("COMPLETED");
    expect(cockpit.requests.filter((r) => r.url === "/api/v1/registry/bundle")).toEqual([]);
    expect(count("composition_attempts")).toBe(0);
    expect(count("agent_specs")).toBe(0);
    expect(runRow(res.body.runId!).composition_revision_id).toBeNull();
    const request = executionRequest(id);
    expect(request.composition_revision_id).toBeNull();
    expect(request.policy).toEqual({
      budget: { enforcement: "advisory" }, timeout: { hardMs: 30 * 60 * 1000, approvalWaitMs: 2 * 3_600_000, verificationMs: 3_600_000 }, approval: { mode: "auto-approve" },
      tools: { mode: "audit" }, checkpoint: { onSoftLimit: true }, isolation: { required: "ambient" },
    });
    // The serialized body is the pre-S5 shape (route explanation, chosen assistant, run) plus the
    // additive 2.14 fields (task id, state, start time). No `composition` key.
    const b = res.body as Record<string, unknown>;
    expect(res.raw).toBe(JSON.stringify({ runId: b.runId, assistantId: "fake-claude", explanation: b.explanation, taskId: id, state: b.state, startedAt: b.startedAt }));
  });
});

describe("POST /api/tasks/:id/start with the composer on", () => {
  it("previews and starts a reviewed composition with the real aos binary", async () => {
    const { app, orchestrator } = await boot();
    await app.listen({ host: "127.0.0.1", port: 0 });
    const origin = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    const bin = fileURLToPath(new URL("../../cli/bin/aos.mjs", import.meta.url));
    const run = promisify(execFile);
    const aos = (...args: string[]) => run(process.execPath, [bin, "task", ...args], {
      env: { ...process.env, AGENT_PLANE_HOME: plane, AGENT_PLANE_WORKSPACE: "personal", AOS_API_URL: origin, AOS_CREDENTIAL_FILE: undefined },
    });
    const id = task("Document the parser entry points");
    const preview = JSON.parse((await aos("compose", id, "--json")).stdout) as PreviewResponse;
    expect(preview.outcome).toEqual({ status: "composed" });
    const digest = preview.compositionDigest!;
    expect(digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    const text = (await aos("compose", id)).stdout;
    expect(text).toContain(`Digest: ${digest}`);
    expect(text).toContain("Harness:");
    expect(text).toContain("Permission:");
    expect(count("runs")).toBe(0);

    const receipt = JSON.parse((await aos("start", id, "--digest", digest, "--json")).stdout);
    expect(receipt).toMatchObject({
      taskId: id, assistantId: "fake-claude",
      composition: { outcome: "persisted", compositionDigest: digest },
    });
    expect(await orchestrator.waitForSettled(id)).toBe("COMPLETED");
    expect(count("runs")).toBe(1);
  });

  it("confirms the previewed digest: persists the revision with the worktree identity, an attempt, and binds the run", async () => {
    await boot();
    const id = task("Add a typed helper to the parser module");
    const preview = await compose(id);
    expect(preview.body.outcome).toEqual({ status: "composed" });
    const digest = preview.body.compositionDigest!;
    const head = git(["rev-parse", "HEAD"]);

    const res = await start(id, { compositionDigest: digest });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      assistantId: "fake-claude", explanation: { chosen: "fake-claude" },
      composition: { attemptId: `CA-${id}-2`, outcome: "persisted", reason: null, compositionDigest: digest, compositionRevisionId: `CR-${id}-1` },
    });
    expect(await built!.orchestrator.waitForSettled(id)).toBe("COMPLETED");

    // The revision and its decision, through the M1 store (validated there) and the history route.
    const shown = await history(id);
    expect(shown.revisions).toHaveLength(1);
    const [revision] = shown.revisions;
    expect(revision!.compositionRevisionId).toBe(`CR-${id}-1`);
    expect(validateAgentSpec(revision!.spec)).toMatchObject({ ok: true });
    expect(validateCompositionDecision(revision!.decision)).toMatchObject({ ok: true });
    expect(revision!.spec).toMatchObject({ composition_revision_id: `CR-${id}-1`, explanation_ref: `CD-${id}-1`, task_id: id });
    expect(revision!.decision).toMatchObject({ id: `CD-${id}-1`, composition_revision_id: `CR-${id}-1` });
    expect(stage(revision!.decision, "confirm")).toMatchObject({ chosen: ["start"], why: `operator confirmed ${digest}` });
    // Stages intent..policy are exactly what the operator previewed.
    expect(revision!.decision.stages.slice(0, 5)).toEqual(preview.body.decision.stages.slice(0, 5));
    expect(shown.attempts.map((a) => [a.origin, a.outcome])).toEqual([["preview", "previewed"], ["start", "persisted"]]);
    const persisted = shown.attempts[1]!;
    expect(persisted).toMatchObject({ id: `CA-${id}-2`, compositionRevisionId: `CR-${id}-1`, compositionDigest: digest, inputsDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/) });

    // The workspace is the worktree identity the ExecutionRequest carries, never a path.
    const request = executionRequest(id);
    const taskRow = built!.tasks.get(id)!;
    expect(revision!.spec.workspace).toEqual({ repository_id: request.repository_id, branch: `task/${id}`, worktree_id: request.worktree_id });
    expect(JSON.stringify(revision!.spec)).not.toContain(root);
    // The worktree branches from the commit the composition's repo signals were read at.
    expect(taskRow.base_ref).toBe(head);
    expect(stage(revision!.decision, "intent").why).toContain(head);

    // One routing row for the start, shared by its attempt, the run's request and the response.
    expect(request.routing_decision_ref).toBe(String(persisted.routingDecisionId));
    expect(request.composition_revision_id).toBe(`CR-${id}-1`);
    const run = runRow(res.body.runId!);
    expect(run).toMatchObject({ task_id: id, composition_revision_id: `CR-${id}-1`, execution_request_id: request.id });
    const taskView = (await built!.app.inject({ method: "GET", url: `/api/tasks/${id}`, headers: auth() })).json() as { runs: Array<{ compositionRevisionId: string | null }> };
    expect(taskView.runs.map((r) => r.compositionRevisionId)).toEqual([`CR-${id}-1`]);
    // runs.composition_revision_id is write-once.
    expect(() => db.prepare("UPDATE runs SET composition_revision_id = NULL WHERE id = ?").run(res.body.runId)).toThrow();
  });

  it("a re-tag with the same digest reaches the next preview; a confirmed revision replays byte-equal", async () => {
    await boot();
    const first = task("Add a typed helper to the parser module");
    const preview = await compose(first);
    expect(stage(preview.body.decision, "assets").chosen).toEqual([TS_REVIEW]);
    expect((await start(first, { compositionDigest: preview.body.compositionDigest! })).status).toBe(200);
    expect(await built!.orchestrator.waitForSettled(first)).toBe("COMPLETED");
    const stored = JSON.stringify((await history(first)).revisions);
    const specRow = db.prepare("SELECT * FROM agent_specs").all();

    // Re-tag in Cockpit: the content, so the asset digest, is unchanged.
    const skill = cockpit.skills.get(TS_REVIEW)!;
    skill.tags = ["writing"];
    expect((await built!.registryFederation.sync()).ok).toBe(true);
    const cached = built!.registryFederation.read().assets.find((a) => a.id === TS_REVIEW)!;
    expect(cached.tags).toEqual(["writing"]);
    expect(cached.digest).toBe(digestOf(skill.body));

    const second = task("Add a typed helper to the lexer module");
    const after = await compose(second);
    expect(after.body.outcome).toEqual({ status: "composed" });
    expect(stage(after.body.decision, "assets").chosen).toEqual([]);
    expect(stage(after.body.decision, "assets").filters.map((f) => f.filter)).toContain("no_tag_match");

    // Tag it back: the skill is selected again with no operator override.
    skill.tags = ["coding", "typescript"];
    await built!.registryFederation.sync();
    expect(stage((await compose(second)).body.decision, "assets").chosen).toEqual([TS_REVIEW]);

    // The confirmed revision is stored whole: the re-tag rewrote none of it.
    expect(JSON.stringify((await history(first)).revisions)).toBe(stored);
    expect(db.prepare("SELECT * FROM agent_specs WHERE task_id = ?").all(first)).toEqual(specRow.filter((r) => (r as { task_id: string }).task_id === first));
  });

  it("starts without a digest when none is sent, and numbers revisions per task", async () => {
    await boot();
    const id = task("Add a typed helper to the parser module");
    const res = await start(id);
    expect(res.status).toBe(200);
    expect(res.body.composition).toMatchObject({ outcome: "persisted", compositionRevisionId: `CR-${id}-1`, attemptId: `CA-${id}-1` });
    expect(await built!.orchestrator.waitForSettled(id)).toBe("COMPLETED");
    const other = task("Add a typed helper to the lexer module");
    expect((await start(other)).body.composition).toMatchObject({ compositionRevisionId: `CR-${other}-1` });
    await built!.orchestrator.waitForSettled(other);
  });

  it("answers 409 with the new preview when the composition drifted, and writes no revision and no run", async () => {
    await boot();
    const id = task("Add a typed helper to the parser module");
    const preview = await compose(id);
    const before = preview.body.compositionDigest!;
    // The base commit moves: the repo signals the composition rests on are no longer the previewed ones.
    commit("README.md", "hello\n");

    const res = await start(id, { compositionDigest: before });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ reason: "composition_drift" });
    const drift = res.body.preview!;
    expect(drift.outcome).toEqual({ status: "composed" });
    expect(drift.compositionDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(drift.compositionDigest).not.toBe(before);
    expect(stage(drift.decision, "confirm")).toMatchObject({ chosen: [], why: "awaiting confirmation" });
    expect(count("agent_specs")).toBe(0);
    expect(count("composition_decisions")).toBe(0);
    expect(count("runs")).toBe(0);
    expect(count("execution_requests")).toBe(0);
    expect(built!.tasks.get(id)!.state).toBe("CREATED");
    // The 409's preview is what /compose shows for the same state, and is recorded as one.
    const fresh = await compose(id);
    expect(fresh.body.compositionDigest).toBe(drift.compositionDigest);
    expect(fresh.body.decision).toEqual(drift.decision);
    expect(attempts(id).map((a) => [a.origin, a.outcome])).toEqual([["preview", "previewed"], ["start", "previewed"], ["preview", "previewed"]]);

    // One more click: the new digest starts.
    const again = await start(id, { compositionDigest: drift.compositionDigest });
    expect(again.status).toBe(200);
    expect(again.body.composition).toMatchObject({ outcome: "persisted", compositionDigest: drift.compositionDigest });
    await built!.orchestrator.waitForSettled(id);
  });

  it("starts route-only when Cockpit is unreachable, with a failed attempt saying why; a sent digest is drift", async () => {
    await boot({ budget: { maxTokens: 5000 } });
    expect((await built!.registryFederation.sync()).ok).toBe(true);
    const id = task("Add a typed helper to the parser module");
    const preview = await compose(id);
    expect(preview.body.outcome).toEqual({ status: "composed" });
    await cockpit.close();

    // The confirmed composition cannot be rendered any more: drift, not a silent route-only start.
    const confirmed = await start(id, { compositionDigest: preview.body.compositionDigest });
    expect(confirmed.status).toBe(409);
    expect(confirmed.body.preview).toMatchObject({ outcome: { status: "failed", reason: "unreachable" }, compositionDigest: null });

    const res = await start(id);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ assistantId: "fake-claude", composition: { outcome: "failed", reason: "unreachable", compositionRevisionId: null, compositionDigest: null } });
    expect(await built!.orchestrator.waitForSettled(id)).toBe("COMPLETED");
    expect(runRow(res.body.runId!).composition_revision_id).toBeNull();
    expect(count("agent_specs")).toBe(0);
    // Route-only: today's request, no revision and no caps, whatever the composer config says.
    const request = executionRequest(id);
    expect(request.composition_revision_id).toBeNull();
    expect(request.policy.budget).toEqual({ enforcement: "advisory" });
    expect(request.policy.approval).toEqual({ mode: "auto-approve" });
    const last = attempts(id).at(-1)!;
    expect(last).toMatchObject({ origin: "start", outcome: "failed", reason: "unreachable", composition_revision_id: null, routing_decision_id: Number(request.routing_decision_ref) });
    expect(last.inputs_digest).toMatch(/^sha256:/);
  });

  it("answers 422 with composer.requireRevision when no revision is possible, and starts nothing", async () => {
    await boot({ requireRevision: true });
    expect((await built!.registryFederation.sync()).ok).toBe(true);
    await cockpit.close();
    const id = task("Add a typed helper to the parser module");
    const res = await start(id);
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ reason: "unreachable", composition: { outcome: "failed", reason: "unreachable" } });
    expect(count("runs")).toBe(0);
    expect(count("execution_requests")).toBe(0);
    expect(built!.tasks.get(id)!.state).toBe("CREATED");
    expect(attempts(id)).toEqual([expect.objectContaining({ origin: "start", outcome: "failed", reason: "unreachable" })]);
  });

  it("tightens the approval mode and carries the caps into the ExecutionRequest; never loosens", async () => {
    await boot({ budget: { maxTokens: 5000, maxRuntimeMs: 60_000, maxCostUsd: 2.5 } });
    // "deploy" is high risk, and the default risk map takes high to prompt-on-escalation.
    const id = task("Deploy the parser module to production");
    expect(await compose(id, {})).toMatchObject({ status: 200, body: { maxRuntimeMs: 60_000 } });
    const abovePolicy = { policy: { budget: { max_runtime_ms: 60_001 } } };
    expect(await compose(id, { overrides: abovePolicy })).toMatchObject({ status: 400, body: { reason: expect.stringContaining("would raise the cap") } });
    const res = await start(id);
    expect(res.status).toBe(200);
    expect(res.body.composition).toMatchObject({ outcome: "persisted" });
    const revision = (await history(id)).revisions[0]!.spec;
    expect(revision.intent.risk).toBe("high");
    expect(revision.policy).toMatchObject({ permission: "prompt-on-escalation", budget: { max_tokens: 5000, max_runtime_ms: 60_000, max_cost_usd: 2.5 } });

    const request = executionRequest(id);
    expect(request.policy.approval).toEqual({ mode: "prompt-on-escalation" });
    // Fake declares no usageReporting, and a cost cap is never bounded: both caps are advisory.
    expect(request.policy.budget).toEqual({ maxTokens: 5000, maxCostUsd: 2.5, enforcement: "advisory" });
    expect(request.policy.timeout).toEqual({ hardMs: 60_000, approvalWaitMs: 2 * 3_600_000, verificationMs: 3_600_000 });
    const stored = db.prepare("SELECT canonical_projection FROM execution_requests WHERE task_id = ?").get(id) as { canonical_projection: string };
    expect(stored.canonical_projection).toContain(`CR-${id}-1`);
    await built!.orchestrator.waitForSettled(id);
  });

  it("composedExecutionPolicy only tightens and bounds tokens only where Prepare would accept it", () => {
    const policy = (permission: AgentSpec["policy"]["permission"], budget: AgentSpec["policy"]["budget"] = {}): AgentSpec["policy"] =>
      ({ revision: { id: "p", digest: `sha256:${"0".repeat(64)}` }, permission, tool_allowlist: [], budget });
    const ws = (approvalMode: ResolvedConfig["policy"]["approvalMode"]) => ({ approvalMode, maxRuntimeMs: 1_800_000 });
    const reporting = { usageAccounting: "cumulative" as const, usageReporting: { maxUnreportedTokens: 100 } } as never;
    expect(composedExecutionPolicy(policy("auto"), ws("prompt-on-escalation"), undefined).approvalMode).toBe("prompt-on-escalation");
    expect(composedExecutionPolicy(policy("auto"), ws("read-only"), undefined).approvalMode).toBe("read-only");
    expect(composedExecutionPolicy(policy("read-only"), ws("auto-approve"), undefined).approvalMode).toBe("read-only");
    expect(composedExecutionPolicy(policy("prompt-on-escalation"), ws("read-only"), undefined).approvalMode).toBe("read-only");
    // Runtime: the stricter of config and the cap.
    expect(composedExecutionPolicy(policy("auto", { max_runtime_ms: 9_999_999 }), ws("auto-approve"), undefined).maxRuntimeMs).toBe(1_800_000);
    expect(composedExecutionPolicy(policy("auto", { max_runtime_ms: 1_000 }), ws("auto-approve"), undefined).maxRuntimeMs).toBe(1_000);
    // Bounded needs a token cap, usage accounting, proven reporting and no cost cap.
    expect(composedExecutionPolicy(policy("auto", { max_tokens: 10 }), ws("auto-approve"), reporting).budget).toEqual({ maxTokens: 10, enforcement: "bounded" });
    expect(composedExecutionPolicy(policy("auto", { max_tokens: 10, max_cost_usd: 1 }), ws("auto-approve"), reporting).budget.enforcement).toBe("advisory");
    expect(composedExecutionPolicy(policy("auto", { max_tokens: 10 }), ws("auto-approve"), { usageAccounting: "cumulative" } as never).budget.enforcement).toBe("advisory");
    expect(composedExecutionPolicy(policy("auto", { max_tokens: 10 }), ws("auto-approve"), { usageAccounting: "none", usageReporting: {} } as never).budget.enforcement).toBe("advisory");
    expect(composedExecutionPolicy(policy("auto"), ws("auto-approve"), reporting).budget).toEqual({ enforcement: "advisory" });
  });

  it("refuses a high-risk start when even the optional revision cannot enforce the permission", async () => {
    await boot({ assistants: { "fake-codex": { provider: "fake", options: { harness: "codex" } } } });
    const id = task("Deploy the parser module to production");
    const res = await start(id);
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ reason: "policy_unenforceable" });
    expect(count("agent_specs")).toBe(0);
    expect(count("execution_requests")).toBe(0);
    expect(count("runs")).toBe(0);
  });

  it("retains the risk floor if the renderer is unavailable", async () => {
    await boot();
    await cockpit.close();
    const id = task("Deploy the parser module to production");
    expect((await start(id)).status).toBe(200);
    expect(executionRequest(id).policy.approval.mode).toBe("prompt-on-escalation");
    await built!.orchestrator.waitForSettled(id);
  });

  it("refuses an override that loosens permission: 400, nothing written, nothing started", async () => {
    await boot({ approvalMode: "prompt-on-escalation" });
    const id = task("Add a typed helper to the parser module");
    const res = await start(id, { overrides: { policy: { permission: "auto" } } });
    expect(res).toMatchObject({ status: 400, body: { error: "override refused", reason: expect.stringMatching(/would loosen/) } });
    for (const body of [{ overrides: { confirm: {} } }, { compositionDigest: "sha256:nope" }, { other: 1 }, { assistantId: "nobody" },
      { assistantId: "fake-claude", overrides: { harness_model: { assistantId: "fake-other" } } }]) {
      expect({ body, status: (await start(id, body)).status }).toEqual({ body, status: 400 });
    }
    expect({ routing: count("routing_decisions"), attempts: count("composition_attempts"), runs: count("runs"), specs: count("agent_specs") })
      .toEqual({ routing: 0, attempts: 0, runs: 0, specs: 0 });
    expect(built!.tasks.get(id)!.state).toBe("CREATED");
  });

  it("does not discard a read-only override when the rendered bundle cannot bind", async () => {
    await boot({ approvalMode: "auto-approve" });
    const id = task("Add a typed helper to the parser module");
    const persist = vi.spyOn(BundledComposition.prototype, "persistRendered").mockReturnValueOnce({
      ok: false, reason: "composition_rejected", detail: "test rejection",
    });
    try {
      const res = await start(id, { overrides: { policy: { permission: "read-only" } } });
      expect(res.body.error).toContain("composition_rejected");
      expect(count("execution_requests")).toBe(0);
      expect(count("runs")).toBe(0);
    } finally { persist.mockRestore(); }
  });

  it("starts with the same override the preview carried, and the override is in the persisted decision", async () => {
    await boot({ approvalMode: "auto-approve" });
    const id = task("Add a typed helper to the parser module");
    const overrides = { policy: { permission: "read-only" } };
    const preview = await compose(id, { overrides });
    const res = await start(id, { compositionDigest: preview.body.compositionDigest, overrides });
    expect(res.status).toBe(200);
    expect(executionRequest(id).policy.approval).toEqual({ mode: "read-only" });
    const decision = (await history(id)).revisions[0]!.decision;
    expect(stage(decision, "policy").override).toMatchObject({ actor: "operator", to: ["permission:read-only", "provisioning:isolated"] });
    // The same digest without the override is a different composition.
    const other = task("Add a typed helper to the parser module");
    const otherPreview = await compose(other, { overrides });
    expect((await start(other, { compositionDigest: otherPreview.body.compositionDigest })).status).toBe(409);
    await built!.orchestrator.waitForSettled(id);
  });

  it("does not compose a start that cannot carry a revision: legacy path or no repository", async () => {
    await boot({ harness: false });
    const id = task("Add a typed helper to the parser module");
    const confirmed = await start(id, { compositionDigest: `sha256:${"b".repeat(64)}` });
    expect(confirmed).toMatchObject({ status: 422, body: { reason: "revision_unbindable", composition: { outcome: "skipped", reason: "legacy_execution_path" } } });
    const before = renders();
    const res = await start(id);
    expect(res.status).toBe(200);
    expect(res.body.composition).toMatchObject({ outcome: "skipped", reason: "legacy_execution_path" });
    expect(renders()).toBe(before);
    expect(await built!.orchestrator.waitForSettled(id)).toBe("COMPLETED");
    expect(runRow(res.body.runId!).composition_revision_id).toBeNull();
  });

  it("records no_repository for a repo-less task on the Harness path and runs it route-only", async () => {
    await boot();
    const id = task("Summarise the meeting notes", false);
    const res = await start(id);
    expect(res.status).toBe(200);
    expect(res.body.composition).toMatchObject({ outcome: "skipped", reason: "no_repository" });
    expect(await built!.orchestrator.waitForSettled(id)).toBe("COMPLETED");
  });

  // The Missions "1+2" report (2026-12-22): a repo-less preview showed "Composed" with a digest, and
  // "Run composed" sent that digest back, which start refused as `revision_unbindable`. A preview must
  // not offer a composition its own start can never carry.
  it("previews a repo-less task as not composed, so running what the preview offered starts route-only", async () => {
    await boot();
    const id = task("1+2", false);
    const preview = await compose(id);
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({ compositionDigest: null, specDraft: null, outcome: { status: "skipped", reason: "no_repository" } });
    expect(attempts(id).at(-1)).toMatchObject({ origin: "preview", outcome: "skipped", reason: "no_repository", composition_digest: null });
    const res = await start(id, preview.body.compositionDigest ? { compositionDigest: preview.body.compositionDigest } : {});
    expect(res.status).toBe(200);
    expect(res.body.composition).toMatchObject({ outcome: "skipped", reason: "no_repository" });
    expect(await built!.orchestrator.waitForSettled(id)).toBe("COMPLETED");
  });

  it("previews a legacy-path task as not composed", async () => {
    await boot({ harness: false });
    const id = task("Add a typed helper to the parser module");
    const preview = await compose(id);
    expect(preview.body).toMatchObject({ compositionDigest: null, outcome: { status: "skipped", reason: "legacy_execution_path" } });
  });

  it("leaks no hostname, home path or token into the database", async () => {
    await boot();
    const id = task("Add a typed helper to the parser module");
    const preview = await compose(id);
    expect((await start(id, { compositionDigest: preview.body.compositionDigest })).status).toBe(200);
    await built!.orchestrator.waitForSettled(id);
    db.pragma("wal_checkpoint(PASSIVE)");
    const files = readdirSync(configDir).filter((f) => f.startsWith("agent-plane.db")).map((f) => join(configDir, f));
    for (const file of files) {
      const bytes = readFileSync(file);
      expect({ file, host: bytes.includes(Buffer.from(HOST)), home: bytes.includes(Buffer.from(home)), token: bytes.includes(Buffer.from("FAKE-")) })
        .toEqual({ file, host: false, home: false, token: false });
    }
  });
});

describe("the revision's model binds the launch (plan §3.1, BIND)", () => {
  const TWO_MODELS = { "fake-claude": { provider: "fake", options: { models: [{ id: "fake-big" }, { id: "fake-small" }] } } } as ResolvedConfig["assistants"];
  const launched = (runId: string) => db.prepare("SELECT model_requested, model_requested_source, model_resolved FROM runs WHERE id = ?").get(runId) as
    { model_requested: string | null; model_requested_source: string | null; model_resolved: string | null };
  const requestModel = (taskId: string) => (db.prepare("SELECT model FROM execution_requests WHERE task_id = ?").get(taskId) as { model: string | null }).model;

  it("launches the revision's model.primary and records that the revision chose it", async () => {
    await boot({ assistants: TWO_MODELS });
    const id = task("Add a typed helper to the parser module");
    const preview = await compose(id);
    expect(preview.body.specDraft!.model.primary.id).toBe("fake-big");
    const res = await start(id, { compositionDigest: preview.body.compositionDigest });
    expect(res.status).toBe(200);
    expect(await built!.orchestrator.waitForSettled(id)).toBe("COMPLETED");
    expect(JSON.parse(requestModel(id)!)).toEqual({ id: "fake-big" });
    // The fake echoes the requested model into run.started, so the served model is the bound one.
    expect(launched(res.body.runId!)).toEqual({ model_requested: "fake-big", model_requested_source: "revision", model_resolved: "fake-big" });
  });

  it("lets the task's model override beat a stage-2 override in the revision too (D2), and records the override as the source", async () => {
    await boot({ assistants: TWO_MODELS });
    const id = built!.tasks.create({ goal: "Add a typed helper to the parser module", repoPath: repo, overrides: { model: "fake-small" } }).taskId;
    // The stage-2 override names fake-big; the task's own override outranks it in stage 2 and at launch.
    const overrides = { harness_model: { model: "fake-big" } };
    const preview = await compose(id, { overrides });
    expect(preview.body.specDraft!.model.primary.id).toBe("fake-small");
    expect(stage(preview.body.decision!, "harness_model").why)
      .toContain("model fake-small from the task's model override, which outranks the operator's stage-2 override (fake-big)");
    const res = await start(id, { compositionDigest: preview.body.compositionDigest, overrides });
    expect(res.status).toBe(200);
    expect(await built!.orchestrator.waitForSettled(id)).toBe("COMPLETED");
    expect(launched(res.body.runId!)).toEqual({ model_requested: "fake-small", model_requested_source: "task-override", model_resolved: "fake-small" });
  });

  it("launches an operator's stage-2 override outside the manifest list: the operator chose it", async () => {
    await boot({ assistants: TWO_MODELS });
    const id = task("Add a typed helper to the parser module");
    const overrides = { harness_model: { model: "fake-unlisted" } };
    const preview = await compose(id, { overrides });
    const res = await start(id, { compositionDigest: preview.body.compositionDigest, overrides });
    expect(res.status).toBe(200);
    expect(await built!.orchestrator.waitForSettled(id)).toBe("COMPLETED");
    expect(launched(res.body.runId!)).toMatchObject({ model_requested: "fake-unlisted", model_requested_source: "stage-override" });
  });

  it("fails the start with revision_model_refused when the assistant no longer offers the bound model; no run, no fallback", async () => {
    await boot({ assistants: TWO_MODELS });
    const first = task("Add a typed helper to the parser module");
    const res = await start(first);
    expect(res.status).toBe(200);
    await built!.orchestrator.waitForSettled(first);
    const revisionId = res.body.composition!.compositionRevisionId!;
    const spec = (await history(first)).revisions[0]!.spec;

    // The assistant's manifest moves on (a K11 continuation reusing that revision sees this).
    const manifest = built!.registry.manifest("fake-claude")!;
    db.prepare("UPDATE assistants SET manifest = ? WHERE id = ?").run(JSON.stringify({ ...manifest, core: { ...manifest.core, models: [{ id: "fake-small" }] } }), "fake-claude");

    const second = task("Add a typed helper to the parser module");
    built!.tasks.transition(second, "ROUTING");
    const reused = { required: false, bind: () => ({ ok: true as const, compositionRevisionId: revisionId, policy: spec.policy }), attachRun: () => {} };
    await expect(built!.orchestrator.startTask(second, "fake-claude" as never, { composition: reused }))
      .rejects.toMatchObject({ name: "LaunchModelRefusedError", reason: "revision_model_refused", model: "fake-big" });
    expect(db.prepare("SELECT COUNT(*) AS n FROM runs WHERE task_id = ?").get(second)).toEqual({ n: 0 });
  });
});

describe("one model order for the preview, the revision and the launch (decision D2)", () => {
  const FOUR_MODELS = { "fake-claude": { provider: "fake", options: { models: [{ id: "fake-big" }, { id: "fake-small" }, { id: "fake-mid" }, { id: "fake-k13" }] } } } as ResolvedConfig["assistants"];
  const SOURCE_WHY: Record<string, string> = {
    "task-override": "the task's model override", "stage-override": "the operator's stage-2 override",
    "k13-applied": "a selector K13 committed in applied mode", revision: "the manifest's first model",
  };
  const combos = [undefined, "fake-small"].flatMap((taskOverride) => [undefined, "fake-mid"].flatMap((stageOverride) =>
    [undefined, "fake-k13"].map((k13Applied) => ({ taskOverride, stageOverride, k13Applied }))));

  it.each(combos)("task $taskOverride, stage-2 $stageOverride, K13 $k13Applied, default fake-big: preview, revision and run agree", async ({ taskOverride, stageOverride, k13Applied }) => {
    const [expected, source] = taskOverride ? [taskOverride, "task-override"] : stageOverride ? [stageOverride, "stage-override"]
      : k13Applied ? [k13Applied, "k13-applied"] : ["fake-big", "revision"];
    await boot({ assistants: FOUR_MODELS });
    k13.selector = k13Applied;
    const id = built!.tasks.create({ goal: "Add a typed helper to the parser module", repoPath: repo, ...(taskOverride ? { overrides: { model: taskOverride } } : {}) }).taskId;
    const overrides = stageOverride ? { harness_model: { model: stageOverride } } : {};

    const preview = await compose(id, { overrides });
    expect(preview.status).toBe(200);
    expect((await compose(id, { overrides })).body.compositionDigest).toBe(preview.body.compositionDigest);
    expect(preview.body.specDraft!.model.primary.id).toBe(expected);
    expect(stage(preview.body.decision!, "harness_model").why).toContain(`model ${expected} from ${SOURCE_WHY[source]}`);

    const res = await start(id, { compositionDigest: preview.body.compositionDigest, overrides });
    expect(res.status).toBe(200);
    expect(await built!.orchestrator.waitForSettled(id)).toBe("COMPLETED");
    const stored = db.prepare("SELECT spec_json FROM agent_specs WHERE composition_revision_id = ?").get(res.body.composition!.compositionRevisionId) as { spec_json: string };
    expect((JSON.parse(stored.spec_json) as AgentSpec).model.primary.id).toBe(expected);
    const run = db.prepare("SELECT model_requested, model_requested_source, model_resolved FROM runs WHERE id = ?").get(res.body.runId) as Record<string, string | null>;
    expect(run).toEqual({ model_requested: expected, model_requested_source: source, model_resolved: expected });
  });

  it("a revision reused by a task whose override differs: the task's override wins and the outranked revision model is said out loud", async () => {
    await boot({ assistants: FOUR_MODELS });
    const first = task("Add a typed helper to the parser module");
    const res = await start(first);
    expect(res.status).toBe(200);
    await built!.orchestrator.waitForSettled(first);
    const revisionId = res.body.composition!.compositionRevisionId!;
    const spec = (await history(first)).revisions[0]!.spec;
    expect(spec.model.primary.id).toBe("fake-big");

    const second = built!.tasks.create({ goal: "Add a typed helper to the parser module", repoPath: repo, overrides: { model: "fake-small" } }).taskId;
    const notices: string[] = [];
    built!.bus.subscribe(second, (e: { kind: string; notice?: { text: string } }) => { if (e.kind === "notice") notices.push(e.notice!.text); });
    built!.tasks.transition(second, "ROUTING");
    const reused = { required: false, bind: () => ({ ok: true as const, compositionRevisionId: revisionId, policy: spec.policy }), attachRun: () => {} };
    const started = await built!.orchestrator.startTask(second, "fake-claude" as never, { composition: reused });
    await built!.orchestrator.waitForSettled(second);
    expect(db.prepare("SELECT model_requested, model_requested_source FROM runs WHERE id = ?").get(started.runId))
      .toEqual({ model_requested: "fake-small", model_requested_source: "task-override" });
    expect(notices).toContain("run requests model fake-small from task-override, which outranks the bound revision's model fake-big");
  });
});

describe("createTaskWorktree baseCommit", () => {
  it("branches from the pinned commit, not from a HEAD that moved", async () => {
    const pinned = git(["rev-parse", "HEAD"]);
    commit("README.md", "moved\n");
    const worktree = await createTaskWorktree(repo, "AG-pin", join(root, "worktrees"), { baseCommit: pinned });
    expect(worktree.baseRef).toBe(pinned);
    expect(execFileSync("git", ["-C", worktree.path, "rev-parse", "HEAD"]).toString("utf8").trim()).toBe(pinned);
    await expect(createTaskWorktree(repo, "AG-bad", join(root, "worktrees"), { baseCommit: "HEAD" })).rejects.toThrow(/full commit id/);
  });
});
