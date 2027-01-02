/**
 * Agentic OS Phase 1, slice C2c-3: the outbound calls that belong to no session, acceptance run or publication.
 * Each one needs the ticket of the request or timer that asked for it, or is listed below as allowed under a hold.
 *
 * The first half drives the guarded ones: `peer` is the custodian, a second connection that moves the workspace at
 * an exact point. The second half reads the source, so a new call site fails here until someone classifies it.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AssistantId } from "@agent-plane/core";
import { credentialPath, readCredential } from "../src/auth/credential-file.js";
import { loadConfig, type ResolvedConfig } from "../src/config.js";
import { openDb, type Db } from "../src/db/index.js";
import { readAdmission, recordAdmission } from "../src/db/workspace-admission.js";
import { scheduleDailyJobs } from "../src/modules/jobs.js";
import { ModelCatalogService, type CatalogSource } from "../src/modules/model-catalog.js";
import type { QuotaProbeFn } from "../src/modules/quota-probe.js";
import type { RegistryFederation } from "../src/modules/registry-federation.js";
import type { EventRetention } from "../src/modules/retention.js";
import { TaskAdmission } from "../src/modules/task-admission.js";
import { buildGuardedServer, buildServer, type BuiltServer, type ServerDeps } from "../src/server.js";

const A = "fake-a" as AssistantId; const B = "fake-b" as AssistantId;
let home = ""; let config: ResolvedConfig; let db: Db; let peer: Db; let built: BuiltServer; let operations = 0;

const move = (action: "close" | "settle" | "reopen") => { recordAdmission(peer, { workspace: config.workspace, operation: `op-${++operations}`, actor: "operator", reason: "maintenance", action, expected: readAdmission(peer, config.workspace) }); };
const hold = () => { move("close"); move("settle"); };
const cycle = () => { hold(); move("reopen"); };
const races = [["held", hold], ["closed and reopened", cycle]] as const;
const once = (fn: () => void) => { let done = false; return () => { if (!done) { done = true; fn(); } }; };
const turns = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };

async function boot(deps: Partial<ServerDeps> = {}, guarded = true, change: (c: typeof config) => void = () => {}): Promise<void> {
  home = mkdtempSync(join(tmpdir(), "admission-outbound-"));
  config = loadConfig({ AGENT_PLANE_HOME: home });
  config.assistants = { [A]: { provider: "fake" }, [B]: { provider: "fake" } };
  config.scheduler = { ...config.scheduler, enabled: true, quotaProbe: true };
  config.registry.cockpit.enabled = true;
  change(config);
  db = openDb(config.dbPath); peer = openDb(config.dbPath);
  recordAdmission(peer, { workspace: config.workspace, operation: `op-${++operations}`, actor: "operator", reason: "fixture", action: "initialize", prior: "open", expected: null });
  move("reopen");
  built = (guarded ? buildGuardedServer : buildServer)({ config, db, modelCatalogSources: [], ...deps });
  built.registry.init();
  await built.registry.syncAll();
}
afterEach(async () => {
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals();
  await built?.app.close(); db?.close(); peer?.close();
  rmSync(home, { recursive: true, force: true });
});
const post = (url: string, payload: object = {}) => built.app.inject({ method: "POST", url, payload, headers: { authorization: `Bearer ${readCredential(credentialPath(config.dir)).secrets[0]!.secret}` } });
const refused = (r: { statusCode: number; json(): unknown }) => { expect(r.statusCode).toBe(409); expect(r.json()).toMatchObject({ reason: "admission_blocked" }); };

/** Two catalog sources; `during` runs inside the first one's call. */
function sources(during: () => void = () => {}) {
  const called: string[] = [];
  const source = (name: string): CatalogSource => ({ name: name as CatalogSource["name"], collect: async () => { called.push(name); if (name === "one") during(); return []; } });
  return { called, modelCatalogSources: [source("one"), source("two")] };
}

describe("quota probes", () => {
  it.each(races)("asks no further provider once the workspace is %s during a tick", async (_name, change) => {
    const asked: string[] = []; const fire = once(() => change());
    const quotaProbeFn: QuotaProbeFn = async (provider) => { asked.push(provider); fire(); return { status: "ok", buckets: [{ bucket: "5h", usedPercent: 10 }] }; };
    await boot({ quotaProbeFn });
    await built.scheduler.tick();
    expect(asked).toHaveLength(1);
    expect(db.prepare("SELECT outcome FROM quota_probes").all()).toEqual([{ outcome: "ok" }]); // the answer it had is kept
  });

  it.each(races)("asks no further provider for a waking task once the workspace is %s", async (_name, change) => {
    const asked: string[] = []; const fire = once(() => change());
    await boot({ quotaProbeFn: async (provider) => { asked.push(provider); fire(); return { status: "ok", buckets: [] }; } });
    const ticket = new TaskAdmission(db, config.workspace).capture();
    const id = db.transaction(() => built.tasks.create({ goal: "wait for quota" }, ticket).taskId).immediate();
    built.scheduler.attach(id, { kind: "quota", assistants: [A, B], notBefore: new Date().toISOString() }, ticket);
    await built.scheduler.wake(id, built.scheduler.condition(id)!.generation, "event", ticket);
    expect(asked).toHaveLength(1);
    expect(built.scheduler.condition(id)).toMatchObject({ state: "active" });
  });
  it("is unchanged without the gate", async () => {
    const asked: string[] = [];
    await boot({ quotaProbeFn: async (provider) => { asked.push(provider); if (asked.length === 1) hold(); return { status: "ok", buckets: [] }; } }, false);
    await built.scheduler.tick();
    expect(asked).toHaveLength(2);
  });
});

describe("model catalog refresh", () => {
  it("runs every source while the generation is current", async () => {
    const s = sources(); await boot(s);
    expect((await post("/api/models/refresh")).statusCode).toBe(200);
    expect(s.called).toEqual(["one", "two"]);
  });
  it("is refused under a hold", async () => {
    const s = sources(); await boot(s); hold();
    refused(await post("/api/models/refresh"));
    expect(s.called).toEqual([]);
  });
  it.each(races)("asks no further source once the workspace is %s", async (_name, change) => {
    const s = sources(() => change()); await boot(s);
    expect((await post("/api/models/refresh")).statusCode).toBe(200);
    expect(s.called).toEqual(["one"]);
  });
});

describe("assistant sync and test", () => {
  it.each(["sync", "test"])("refuses %s under a hold and does not touch the assistant", async (action) => {
    await boot(); hold();
    const describeA = vi.spyOn(built.registry.adapter(A), "describe");
    refused(await post(`/api/assistants/${A}/${action}`));
    expect(describeA).not.toHaveBeenCalled();
  });
  it.each(["sync", "test"])("allows %s while the workspace is open", async (action) => {
    await boot();
    expect((await post(`/api/assistants/${A}/${action}`)).statusCode).toBe(200);
  });
});

describe("the daily job", () => {
  async function run(during: () => void, gate: boolean, onDescribe: () => void = () => {}) {
    const s = sources(during); await boot(s);
    const synced: string[] = []; const federation = { sync: vi.fn(async () => ({ ok: true }) as never) };
    for (const id of [A, B]) {
      const adapter = built.registry.adapter(id); const real = adapter.describe.bind(adapter);
      vi.spyOn(adapter, "describe").mockImplementation(async () => { synced.push(id); if (id === A) onDescribe(); return real(); });
    }
    db.prepare("DELETE FROM capability_probes").run();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }); vi.setSystemTime(new Date("2030-01-01T06:59:59"));
    const errors: unknown[] = [];
    const stop = scheduleDailyJobs(7, built.registry, { archive: () => 0 } as unknown as EventRetention, { error: (...e) => errors.push(e) }, new ModelCatalogService(db, built.registry, undefined, s.modelCatalogSources), federation, gate ? new TaskAdmission(db, config.workspace) : undefined);
    return { s, synced, federation, errors, fire: async () => { await vi.advanceTimersByTimeAsync(1_500); await turns(); stop(); } };
  }

  it("describes no assistant and refreshes no catalog under a hold; the loopback registry read still runs", async () => {
    const job = await run(() => {}, true); hold();
    await job.fire();
    expect(job.synced).toEqual([]);
    expect(job.s.called).toEqual([]);
    expect(job.federation.sync).toHaveBeenCalledTimes(1);
    expect(job.errors).toEqual([]);
  });
  it.each(races)("stops between two sources when the workspace is %s", async (_name, change) => {
    const job = await run(() => change(), true);
    await job.fire();
    expect(job.synced).toEqual([A, B]);
    expect(job.s.called).toEqual(["one"]);
  });
  it.each(races)("describes no further assistant when the workspace is %s", async (_name, change) => {
    const job = await run(() => {}, true, () => change());
    await job.fire();
    expect(job.synced).toEqual([A]);
    expect(job.s.called).toEqual([]);
  });
  it("is unchanged without the gate", async () => {
    const job = await run(() => {}, false); hold();
    await job.fire();
    expect(job.synced).toEqual([A, B]);
    expect(job.s.called).toEqual(["one", "two"]);
  });
});

describe("installed-agent actions", () => {
  const digest = "sha256:" + "a".repeat(64);
  const pair = { packageDigest: digest, skillId: "installed.skill:diy", serverId: "installed.diy.server",
    manifest: { id: "diy", name: "DIY", version: "1.0.0", intentTags: ["shelf"], tools: [{ name: "diy.plan", effect: "read", description: "Plan", examples: [], params: { type: "object", properties: {} } }],
      settings: {}, secretRefs: [], storage: { engine: "sqlite", migrations: [] }, askFirst: [], schedules: [], surfaces: [] } };
  const assets = [pair.skillId, pair.serverId].map((id, i) => ({ id, digest, kind: i ? "mcp_server" : "skill", nativeKind: "installed-agent", installedAgent: pair, enabled: true, installedAt: "2026-12-18T10:00:00Z",
    name: "DIY", description: "Plan", tags: [], targets: [], compatibility: { assistants: ["claude"] }, requirements: { secretRefs: [] }, conflicts: [], lineage: { origin: "library" },
    ...(i ? { mcp: { transport: "stdio", command: "node", args: [digest], env: {} } } : {}) }));
  const registryFederation = { read: () => ({ enabled: true, stale: false, snapshotDigest: digest, assets }), sync: async () => ({ ok: true }), recentChanges: () => [] } as unknown as RegistryFederation;

  it("changes nothing in Cockpit under a hold, and does while open", async () => {
    await boot({ registryFederation });
    // Open, each tool route passes the gate and stops only because no management token is set.
    expect((await post("/api/cockpit/tools/claude-skills:tdd/remove", { digest })).statusCode).toBe(503);
    expect((await post("/api/cockpit/trash/claude-skills:tdd-1767000000000/restore")).statusCode).toBe(503);
    expect((await post(`/api/cockpit/looks/${digest}/install`)).statusCode).toBe(503);
    expect((await post("/api/cockpit/finds/2026-12-01:claude-skills:tdd/dismiss")).statusCode).toBe(503);
    const sent = vi.fn(async () => new Response(null, { status: 200 })); vi.stubGlobal("fetch", sent);
    hold();
    refused(await post("/api/installed-agents/diy/disable"));
    refused(await post("/api/installed-agents/diy/install"));
    refused(await post("/api/installed-agents/diy/approve"));
    refused(await post("/api/cockpit/tools/claude-skills:tdd/remove", { digest }));
    refused(await post("/api/cockpit/trash/claude-skills:tdd-1767000000000/restore"));
    refused(await post(`/api/cockpit/looks/${digest}/install`));
    refused(await post("/api/cockpit/finds/2026-12-01:claude-skills:tdd/dismiss"));
    expect(sent).not.toHaveBeenCalled();
    move("reopen");
    expect((await post("/api/installed-agents/diy/disable")).statusCode).toBe(200);
    expect(sent).toHaveBeenCalledTimes(1);
  });
  it.each(["install", "approve"])("%s approves the shown version while open", async (action) => {
    await boot({ registryFederation });
    vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: RequestInit) => init?.method === "POST" ? new Response(null, { status: 200 })
      : Response.json([{ manifest: pair.manifest, digest, enabled: null }])));
    const act = () => post(`/api/installed-agents/diy/${action}`, { packageDigest: digest });
    hold();
    refused(await act());
    expect(db.prepare("SELECT count(*) n FROM app_approvals").get()).toEqual({ n: 0 });
    move("reopen");
    expect((await act()).json()).toEqual({ ok: true });
    expect(db.prepare("SELECT app_id, package_digest FROM app_approvals").all()).toEqual([{ app_id: "diy", package_digest: digest }]);
  });
});

describe("the task classification shadow", () => {
  const goal = "תקן את ה־parser ואז עשה push ל־remote המשותף";
  it.each(races)("sends no goal when the workspace is %s right after the task was created", async (_name, change) => {
    const sent = vi.fn(async () => new Response(null, { status: 503 }));
    await boot({ geminiShadowLab: { key: "FAKE-gemini-not-real", timeoutMs: 3000, fetch: sent as never } });
    const gate = new TaskAdmission(db, config.workspace); const ticket = gate.capture();
    db.transaction(() => built.tasks.create({ goal }, ticket)).immediate();
    change(); await turns();
    expect(sent).not.toHaveBeenCalled();
    if (readAdmission(peer, config.workspace).phase !== "open") move("reopen");
    db.transaction(() => built.tasks.create({ goal }, gate.capture())).immediate();
    await turns();
    expect(sent).toHaveBeenCalledTimes(1);
  });
});

describe("the size of a task by its meaning", () => {
  it("sends no goal for a preview or a create while the workspace is held", async () => {
    const sent = vi.fn(async () => new Response(null, { status: 503 }));
    vi.stubEnv("JEV_TEST_KEY", "FAKE-jev-not-real");
    try {
      await boot({ taskSizeFetch: sent as never }, true, (c) => { c.decisions.typesafeApiKeyRef = "JEV_TEST_KEY"; c.decisions.sites["task-classifier"] = { mode: "applied", dailyCapUsd: 0.5 }; });
      hold();
      await post("/api/tasks/preview", { goal: "one" }); refused(await post("/api/tasks", { goal: "one" }));
      expect(sent).not.toHaveBeenCalled();
      move("reopen");
      expect((await post("/api/tasks", { goal: "one" })).statusCode).toBe(201);
      expect(sent).toHaveBeenCalledTimes(1);
    } finally { vi.unstubAllEnvs(); }
  });
});

/* -------------------------------------------------------------- the list -- */

const root = fileURLToPath(new URL("../../../", import.meta.url));
const files = (dir: string): string[] => readdirSync(join(root, dir), { withFileTypes: true })
  .flatMap((e) => (e.isDirectory() ? files(`${dir}/${e.name}`) : e.name.endsWith(".ts") ? [`${dir}/${e.name}`] : []));
/** The server's own code. The provider lab and `bin/` are separate commands: a hold on the plane does not reach them. */
const SERVER = ["apps/api/src", "packages/adapters/src", "packages/core/src", "packages/oidc/src"].flatMap(files)
  .filter((f) => !f.startsWith("apps/api/src/provider-lab/") && !f.startsWith("apps/api/src/bin/"));
const code = (file: string) => readFileSync(join(root, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
function sites(pattern: RegExp): Record<string, number> {
  const found: Record<string, number> = {};
  for (const file of SERVER) { const n = code(file).match(pattern)?.length ?? 0; if (n) found[relative("apps/api/src", file).startsWith("..") ? file : relative("apps/api/src", file)] = n; }
  return found;
}
const counts = (list: Record<string, Site>) => Object.fromEntries(Object.entries(list).map(([f, [n]]) => [f, n]));

/**
 * GUARDED needs a current ticket. The other labels say why a call may go on under a hold:
 * SESSION  part of a session that was already admitted. What a close does to those is the owner's decision in D.
 * READ     reads, sends no task content and changes nothing outside.
 * LOCAL    this machine only: sign-in, listeners, or stopping and watching processes.
 * OFFLINE  only a separate command uses it.
 * PORT     a client whose callers are classified under EFFECTS.
 */
type Label = "GUARDED" | "SESSION" | "READ" | "LOCAL" | "OFFLINE" | "PORT";
type Site = readonly [count: number, label: Label, why: string];

const NETWORK: Record<string, Site> = {
  "modules/anthropic-prices.ts": [1, "PORT", "a catalog source; `modelCatalog.refresh` asks before each one"],
  "modules/artificial-analysis.ts": [1, "PORT", "a catalog source; `modelCatalog.refresh` asks before each one"],
  "modules/autopilot-dispatcher.ts": [2, "PORT", "the Git port's own `fetch`"],
  "modules/autopilot-heartbeat.ts": [2, "READ", "says the plane is alive and nothing else; silence under a hold would raise a false alarm"],
  "modules/cockpit-health.ts": [1, "READ", "what Cockpit says about its own parts, on loopback"],
  "modules/cockpit-manage.ts": [1, "GUARDED", "changes a tool in Cockpit on loopback; the server asks first"],
  "modules/bundle-request.ts": [2, "READ", "renders a bundle in Cockpit on loopback; the start it is for has its own ticket"],
  "modules/decision-model.ts": [1, "SESSION", "judges a tool call of a running session"],
  "modules/decision-typesafe.ts": [3, "SESSION", "judges a tool call of a running session"],
  "modules/gemini-task-shadow.ts": [2, "GUARDED", "sends the goal; the server checks the creating request's generation first"],
  "modules/jev-task-shadow.ts": [2, "GUARDED", "sends the goal; same check as the Gemini shadow"],
  "modules/small-task-shadow.ts": [2, "GUARDED", "sends the goal to two candidates; same check as the Gemini shadow, both sent before the first await"],
  "modules/task-size-judge.ts": [1, "GUARDED", "sends the goal; the server asks for an open workspace right before it, in the same turn"],
  "modules/k20-judge-replay.ts": [4, "OFFLINE", "`bin/k20-judge-replay`"],
  "modules/memory-federation.ts": [2, "READ", "the memory bundle snapshot from Cockpit on loopback"],
  "modules/mission-fix.ts": [2, "READ", "GET only: the log of a check that failed, from GitHub and the store it names; never the token to the store"],
  "modules/mission-follow.ts": [1, "READ", "`git fetch` of the base branch from the repository's own origin, to see where a mission started"],
  "modules/model-catalog.ts": [1, "PORT", "the transport it hands its sources"],
  "modules/ollama-classification.ts": [2, "GUARDED", "a loopback model; same check as the Gemini shadow"],
  "modules/publications.ts": [3, "PORT", "the GitHub client"],
  "modules/quota-probe.ts": [1, "GUARDED", "`refresh` asks before each provider"],
  "modules/registry-federation.ts": [2, "READ", "the registry snapshot from Cockpit on loopback"],
  "modules/repository-base.ts": [1, "READ", "`git fetch` of one branch from the repository's own origin, before a start or a preview"],
  "modules/harness/install-rule.ts": [1, "READ", "`git fetch` of main from the repository's own origin, before the install rule compares with it"],
  "modules/waiting-pull-requests.ts": [2, "READ", "GET only: the open pull requests of two repositories and their checks, and the one of a followed mission"],
  "packages/oidc/src/index.ts": [3, "LOCAL", "sign-in"],
  "server.ts": [3, "GUARDED", "every request to Cockpit about apps goes through one function, and the ones that change something ask first; the others are types"],
};
const PROCESSES: Record<string, Site> = {
  "auth/remote/index.ts": [1, "LOCAL", "the remote sign-in listener"],
  "auth/remote/proxy.ts": [2, "LOCAL", "the remote sign-in listener"],
  "auth/remote/unix-listener.ts": [1, "LOCAL", "the remote sign-in listener"],
  "modules/acceptance-run.ts": [1, "GUARDED", "C2c-1: each command and the dependency fetch"],
  "modules/autopilot-dispatcher.ts": [1, "PORT", "the Git port"],
  "modules/capability-probe.ts": [1, "GUARDED", "`--version`, inside a guarded assistant sync"],
  "modules/composer/repo-signals.ts": [1, "LOCAL", "reads the local repository"],
  "modules/decision-model.ts": [1, "SESSION", "judges a tool call of a running session"],
  "modules/exit-evidence.ts": [1, "LOCAL", "watches and stops processes"],
  "modules/harness/provider-processes.ts": [1, "LOCAL", "watches processes"],
  "modules/harness/workspace-authority.ts": [1, "SESSION", "a running session's own commands"],
  "modules/installed-version.ts": [1, "READ", "local Git only: this checkout and the deploy tool's copy of main; nothing is fetched"],
  "modules/publications.ts": [1, "PORT", "the Git port; its push is guarded by C2c-2"],
  "modules/run-version.ts": [1, "LOCAL", "`--version` only"],
  "modules/task-diff.ts": [1, "LOCAL", "reads the local repository"],
  "modules/verification-coordinator.ts": [1, "SESSION", "verifies a running session's work"],
  "modules/waiting-pull-requests.ts": [1, "READ", "`git fetch` of pull requests into a clone of its own, and the merge rule on them"],
  "packages/adapters/src/claude.ts": [2, "SESSION", "entered with an attempt permit (C2b-1)"],
  "packages/adapters/src/codex-app-server-history.ts": [1, "SESSION", "reads the thread of a session"],
  "packages/adapters/src/codex-app-server-runtime.ts": [2, "SESSION", "entered with an attempt permit (C2b-1)"],
  "packages/adapters/src/codex-probe.ts": [2, "SESSION", "checks a profile before its own start; sends no model request"],
  "packages/adapters/src/codex-rate-limits.ts": [1, "PORT", "the Codex quota probe"],
  "packages/adapters/src/codex-sdk-binary.ts": [1, "LOCAL", "finds the binary"],
  "packages/adapters/src/codex.ts": [1, "SESSION", "entered with an attempt permit (C2b-1)"],
  "packages/adapters/src/cursor.ts": [1, "SESSION", "entered with an attempt permit (C2b-1)"],
  "packages/adapters/src/review-isolation.ts": [2, "LOCAL", "types only: builds the options a review is launched with"],
  "packages/core/src/protected-unix-listener.ts": [2, "LOCAL", "a listener"],
  "packages/oidc/src/testing.ts": [2, "OFFLINE", "a test issuer"],
  "repo/git.ts": [1, "LOCAL", "local Git, and one branch fetched from origin (NETWORK, `modules/repository-base.ts`)"],
};
const EFFECTS: Record<string, Site> = {
  "auth/index.ts": [1, "LOCAL", "describes a sign-in session"],
  "modules/autopilot-dispatcher.ts": [7, "GUARDED", "C2a: ticket before each selection or reservation step; `scope` only reads"],
  "modules/composer/service.ts": [2, "READ", "the registry snapshot from Cockpit on loopback"],
  "modules/decision.ts": [1, "LOCAL", "lists the configured judges"],
  "modules/jobs.ts": [3, "GUARDED", "the daily job, with the gate; its registry read goes on"],
  "modules/mission-follow.ts": [3, "GUARDED", "the ticket is proved in the transaction that records the push, the create or the ready mark, as C2c-2"],
  "modules/publications.ts": [2, "GUARDED", "C2c-2: the ticket is proved in the transaction that records the push or create"],
  "modules/registry.ts": [1, "PORT", "inside an assistant sync"],
  "modules/scheduler.ts": [1, "GUARDED", "the wake's and the tick's quota probes"],
  "packages/adapters/src/openrouter.ts": [1, "PORT", "delegates to the Codex adapter"],
  "plane.ts": [5, "GUARDED", "D-3: the assistant sync at boot asks before each one; four snapshot reads from Cockpit on loopback go on"],
  "server.ts": [7, "GUARDED", "assistant sync, model refresh, the shadow; the four registry syncs are loopback reads"],
};

describe("every outbound call site is classified", () => {
  it("network: each use of fetch", () => {
    expect(sites(/(?<![.\w])(?:globalThis\.)?fetch\b(?=\s*[(;,)]|\s*$)|(?:(?<!git|real)\.fetch|fetchImpl|fetchFn|fetcher)\(/gm)).toEqual(counts(NETWORK));
  });
  it("the boot gives the daily job the gate", () => {
    expect(code("apps/api/src/plane.ts")).toMatch(/scheduleDailyJobs\([^\n]*, admission\);/);
  });
  it("processes, sockets and provider SDKs: each module that can start or open one", () => {
    expect(sites(/from "(?:node:)?(?:child_process|http|https|http2|net|tls|dgram)"|import\("(?:node:)?(?:child_process|http|https|http2|net|tls|dgram)"\)|from "(?:@anthropic-ai|@openai|@cursor|openai)[^"]*"/g)).toEqual(counts(PROCESSES));
  });
  it("effects: each caller of a port that changes or asks something outside", () => {
    expect(sites(/\.(?:describe|createPull|markReady|createRef|createCommit|pushWithLease)\(|[gG]it(?:\(\))?\.fetch\(|probes\??\.refresh\(|atalog\??\.refresh\(|ederation\??\.sync\(|egistry\.sync(?:ChangedAll|Changed|All)?\(|hadow\.observe\(/g)).toEqual(counts(EFFECTS));
  });
});
