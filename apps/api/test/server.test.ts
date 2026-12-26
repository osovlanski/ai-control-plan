import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { openDb, type Db } from "../src/db/index.js";
import { buildServer, type BuiltServer } from "../src/server.js";
import { atomicWriteCredential, credentialPath, readCredential } from "../src/auth/credential-file.js";
import { insertDecisionRecord } from "../src/modules/decision.js";

let home: string;
let db: Db;
let built: BuiltServer;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "agent-plane-srv-"));
});

afterEach(async () => {
  await built.app.close();
  db.close();
  rmSync(home, { recursive: true, force: true });
});

function makeApp(composer?: { enabled: boolean; requireRevision: boolean }): BuiltServer {
  const config = loadConfig({ AGENT_PLANE_HOME: home });
  if (composer) Object.assign(config.composer, composer);
  db = openDb(config.dbPath);
  built = buildServer({ config, db });
  built.registry.init();
  return built;
}

function bearer() { return { authorization: `Bearer ${readCredential(credentialPath(loadConfig({ AGENT_PLANE_HOME: home }).dir)).secrets[0]!.secret}` }; }

describe("api server", () => {
  it("publishes a versioned read-only integration contract", async () => {
    const { app } = makeApp();
    const res = await app.inject({ method: "GET", url: "/api/meta", headers: bearer() });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      apiVersion: "2.66",
      eventVersion: "1.0",
      authRequired: true,
      capabilities: [
        "tasks.read",
        "events.read",
        "events.stream",
        "routing.read",
        "sessions.read",
        "verification.read",
        "approvals.read",
        "schedules.read",
        "models.read",
        "context.read",
        "decisions.read",
        "registry.read",
        "telemetry.read",
        "memory.read",
        "commands.write",
        "tasks.create",
        "tasks.start",
        "usage.write",
      ],
    });
  });

  it("reports health with workspace and migration count", async () => {
    const { app } = makeApp();
    const res = await app.inject({ method: "GET", url: "/api/health", headers: bearer() });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toBe("ok");
    expect(body.workspace).toBe("personal");
    expect(body.migrations).toBeGreaterThanOrEqual(1); // grows each phase; not a fact worth pinning
  });

  it("exposes workspace policy without any secrets", async () => {
    const { app } = makeApp();
    const res = await app.inject({ method: "GET", url: "/api/workspace", headers: bearer() });
    const body = res.json();
    expect(body.failover.softThresholdPct).toBe(85);
    expect(body.assistants).toEqual(["personal-claude", "personal-codex"]);
    expect(JSON.stringify(body)).not.toMatch(/key|token|secret/i);
  });

  it.each([
    { enabled: false, requireRevision: false },
    { enabled: false, requireRevision: true },
    { enabled: true, requireRevision: false },
    { enabled: true, requireRevision: true },
  ])("advertises composer config %j in workspace", async (composer) => {
    const { app } = makeApp(composer);
    const res = await app.inject({ method: "GET", url: "/api/workspace", headers: bearer() });
    expect(res.statusCode).toBe(200);
    expect(res.json().composer).toEqual(composer);
  });

  it("says whether a create may ask for the agent lane, without exposing the agent user's paths (2.41)", async () => {
    const { app } = makeApp();
    const off = await app.inject({ method: "GET", url: "/api/workspace", headers: bearer() });
    expect(off.json().execution).toEqual({ agentUser: false });
    await app.close(); db.close();

    const config = loadConfig({ AGENT_PLANE_HOME: home });
    config.execution.agentUser = {
      user: "aos-agent", group: "aos-agent", sudo: "/usr/bin/sudo", wrapper: "/opt/aos/run-as-agent", executable: "/opt/aos/claude",
      profilesRoot: "/srv/FAKE-profiles-not-real", worktreesRoot: "/srv/FAKE-worktrees-not-real",
    } as NonNullable<typeof config.execution.agentUser>;
    db = openDb(config.dbPath);
    built = buildServer({ config, db });
    built.registry.init();
    const on = await built.app.inject({ method: "GET", url: "/api/workspace", headers: bearer() });
    expect(on.json().execution).toEqual({ agentUser: true });
    expect(on.body).not.toContain("FAKE-");
  });

  it.each([
    { applyEffort: false, single: true, applies: false },
    { applyEffort: true, single: false, applies: false },
    { applyEffort: true, single: true, applies: true },
  ])("says whether a start hands over the planned effort: %j (2.54)", async ({ applyEffort, single, applies }) => {
    const config = loadConfig({ AGENT_PLANE_HOME: home });
    if (applyEffort) config.models.selection.applyEffort = true;
    config.execution.harnessModes = { single };
    db = openDb(config.dbPath);
    built = buildServer({ config, db });
    built.registry.init();
    const res = await built.app.inject({ method: "GET", url: "/api/workspace", headers: bearer() });
    expect(res.json().routing).toEqual({ appliesEffort: applies });
  });

  it("seeds default assistants from config", async () => {
    const { app } = makeApp();
    const res = await app.inject({ method: "GET", url: "/api/assistants", headers: bearer() });
    const body = res.json() as Array<{ id: string; provider: string; enabled: boolean }>;
    expect(body.map((a) => [a.id, a.provider, a.enabled])).toEqual([
      ["personal-claude", "anthropic", true],
      ["personal-codex", "openai", true],
    ]);
  });

  it("rejects task creation without a goal and outside the repo allowlist", async () => {
    const { app } = makeApp();
    expect(
      (await app.inject({ method: "POST", url: "/api/tasks", headers: bearer(), payload: {} })).statusCode,
    ).toBe(400);
    const res = await app.inject({
      method: "POST",
      url: "/api/tasks",
      headers: bearer(),
      payload: { goal: "x", repoPath: "/not/allowed" },
    });
    expect(res.statusCode).toBe(403);
  });

  it("terminalises a stranded Harness session on boot when its mode is disabled, instead of blanket-failing the task", async () => {
    makeApp();
    // A RUNNING task whose newest run is a live Harness execution session, and
    // whose task.mode ("single") is disabled in this server's default config
    // (harnessModes.single: false) — the rollback-terminalisation policy
    // (increment 3, D6) applies: the session must reach a terminal state on
    // this boot, not be offered for resume (nothing will ever consume it).
    db.prepare(
      "INSERT INTO tasks (id, goal, envelope, state, created_at, updated_at) VALUES ('AG-boot', 'g', ?, 'RUNNING', 't', 't')",
    ).run(JSON.stringify({ status: { state: "RUNNING" } }));
    db.prepare(
      "UPDATE assistants SET manifest = ? WHERE id = 'personal-claude'",
    ).run(
      JSON.stringify({
        assistantId: "personal-claude",
        provider: "anthropic",
        core: { models: [{ id: "m" }], canResume: true, canMcp: false, supportsMidRunInput: true, reportsUsage: true, reportsLimits: true, execution: { shell: true, filesystem: true, web: "no" }, auth: { state: "ok" } },
        providerDetail: {},
        evidence: { source: "runtime-probe", observedAt: "t" },
      }),
    );
    db.prepare(
      `INSERT INTO execution_requests
         (id, task_id, attempt, assistant_id, routing_decision_ref, request_fingerprint, fingerprint_algorithm,
          prompt_source, rendered_prompt_digest, policy, verification, origin, canonical_projection, created_at)
       VALUES ('erq-boot', 'AG-boot', 1, 'personal-claude', 'rd', 'fp', 'alg', 'fresh', 'd',
               '{"budget":{"enforcement":"advisory"}}', '[]', '{"kind":"fresh"}', '{}', 't')`,
    ).run();
    db.prepare(
      `INSERT INTO runs
         (id, task_id, assistant_id, state, session_state, version, execution_request_id, provider_session_ref,
          provider_start_acked, cancel_requested, attempt, started_at)
       VALUES ('harness-sess', 'AG-boot', 'personal-claude', 'ACTIVE', 'RUNNING', 3, 'erq-boot', 'psr_x', 1, 0, 1, 't')`,
    ).run();

    const reconciled = await built.orchestrator.reconcileOnBoot();

    // The bridge is now wired for every composition root (increment 3, D6), so a
    // harness-owned in-flight task is handled by the Harness sweep, not counted
    // as a legacy orphan.
    expect(reconciled).toBe(0);
    // Harness session: terminalised (mode disabled), not stomped by the legacy
    // blanket-fail and not left dangling as a resume offer nobody will consume.
    const sess = db.prepare("SELECT state, session_state FROM runs WHERE id = 'harness-sess'").get() as {
      state: string;
      session_state: string;
    };
    expect(sess.session_state).toBe("FAILED");
    expect(sess.state).toBe("ENDED_ERROR");
    expect(db.prepare("SELECT COUNT(*) AS n FROM execution_results WHERE session_id = 'harness-sess'").get()).toEqual({
      n: 1,
    });
    expect(
      db.prepare("SELECT COUNT(*) AS n FROM events WHERE run_id = 'harness-sess' AND type = 'recovery.decision'").get(),
    ).toEqual({ n: 2 }); // lease_taken_over + mode_disabled_terminalized
  });

  it("creates a task and serves it with envelope and empty runs", async () => {
    const { app } = makeApp();
    const created = await app.inject({
      method: "POST",
      url: "/api/tasks",
      headers: bearer(),
      payload: { goal: "Fix the auth bug", constraints: ["no breaking changes"] },
    });
    expect(created.statusCode).toBe(201);
    const envelope = created.json();
    expect(envelope.status.state).toBe("CREATED");
    expect(envelope.decisions[0]).toMatchObject({ text: "no breaking changes", madeBy: "user" });

    const res = await app.inject({ method: "GET", url: `/api/tasks/${envelope.taskId}`, headers: bearer() });
    const body = res.json();
    expect(body.state).toBe("CREATED");
    expect(body.runs).toEqual([]);
    expect(body.active).toBe(false);
  });
});

describe("GET /api/decisions/read-only-pass (read-only pass S1, API 2.39)", () => {
  const insert = (verdict: string, reason: string, specIds: string[], requestId: string | null) =>
    db
      .prepare(
        `INSERT INTO read_only_pass_records (session_id, task_id, provider_request_id, mode, verdict, reason, spec_version, spec_ids, tool_name, decided_at)
         VALUES ('s1', 'AG-1', ?, 'shadow', ?, ?, 'ro-1', ?, 'Bash', '2030-01-01T00:00:00.000Z')`,
      )
      .run(requestId, verdict, reason, JSON.stringify(specIds));
  /** A second credential holding exactly `caps`. */
  const only = (caps: string[]) => {
    const path = credentialPath(loadConfig({ AGENT_PLANE_HOME: home }).dir);
    const file = readCredential(path);
    const secret = `FAKE-ro-pass-${caps.join("-")}-not-real-0123456789`;
    file.secrets.push({ kid: `k_${caps.length}${caps[0]}`, secret, capabilities: caps, createdAt: new Date().toISOString(), notAfter: null } as (typeof file.secrets)[number]);
    atomicWriteCredential(path, file);
    return { authorization: `Bearer ${secret}` };
  };

  it("requires authentication", async () => {
    const { app } = makeApp();
    expect((await app.inject({ method: "GET", url: "/api/decisions/read-only-pass" })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: "/api/decisions/read-only-pass/review" })).statusCode).toBe(401);
  });

  it("serves counts with the mode and the kill switch state", async () => {
    const { app } = makeApp();
    insert("read-only", "ok", ["git-status"], "apr_1");
    insert("not-read-only", "unknown-subcommand", [], "apr_2");
    let res = await app.inject({ method: "GET", url: "/api/decisions/read-only-pass", headers: bearer() });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ mode: "off", killed: false, specVersion: "ro-1", total: 2, byVerdict: { "read-only": 1, "not-read-only": 1 }, bySpec: { "git-status": 1 } });
    writeFileSync(join(loadConfig({ AGENT_PLANE_HOME: home }).dir, "read-only-pass.disabled"), "");
    res = await app.inject({ method: "GET", url: "/api/decisions/read-only-pass?since=2031-01-01", headers: bearer() });
    expect(res.json()).toMatchObject({ killed: true, total: 0, since: "2031-01-01T00:00:00.000Z" });
    expect((await app.inject({ method: "GET", url: "/api/decisions/read-only-pass?since=nope", headers: bearer() })).statusCode).toBe(400);
  });

  it("the review list needs events.read, which decisions.read alone does not give", async () => {
    const { app } = makeApp();
    insert("read-only", "ok", ["git-status"], "apr_1");
    const decisionsOnly = only(["decisions.read"]);
    expect((await app.inject({ method: "GET", url: "/api/decisions/read-only-pass", headers: decisionsOnly })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/api/decisions/read-only-pass/review", headers: decisionsOnly })).statusCode).toBe(403);
    const eventsOnly = only(["events.read"]);
    const res = await app.inject({ method: "GET", url: "/api/decisions/read-only-pass/review?verdict=read-only&limit=5", headers: eventsOnly });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ rows: [expect.objectContaining({ verdict: "read-only", specIds: ["git-status"], command: null })] });
    expect((await app.inject({ method: "GET", url: "/api/decisions/read-only-pass/review?verdict=yes", headers: eventsOnly })).statusCode).toBe(400);
    expect((await app.inject({ method: "GET", url: "/api/decisions/read-only-pass/review?limit=0", headers: eventsOnly })).statusCode).toBe(400);
  });
});

describe("GET /api/decisions (M16 K18)", () => {
  it("requires authentication", async () => {
    const { app } = makeApp();
    expect((await app.inject({ method: "GET", url: "/api/decisions" })).statusCode).toBe(401);
  });

  it("reads back rows written for the tool-gate site, most recent first", async () => {
    const { app } = makeApp();
    insertDecisionRecord(
      db,
      { site: "tool-gate", state: { toolName: "shell" }, questions: { denied: { kind: "noul", instructions: "x" } }, budgetMs: 50 },
      { answers: { denied: { kind: "noul", value: 0 } }, provider: "rules", latencyMs: 1 },
      { mode: "shadow" },
      "2026-09-22T00:00:00.000Z",
    );
    insertDecisionRecord(
      db,
      { site: "tool-gate", state: { toolName: "write" }, questions: { denied: { kind: "noul", instructions: "x" } }, budgetMs: 50 },
      { answers: { denied: { kind: "noul", value: 1 } }, provider: "rules", latencyMs: 2 },
      { mode: "shadow" },
      "2026-09-22T00:00:01.000Z",
    );

    const res = await app.inject({ method: "GET", url: "/api/decisions", headers: bearer() });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { decisions: Array<{ provider: string; mode: string; site: string; answers: unknown }> };
    expect(body.decisions).toHaveLength(2);
    expect(body.decisions.every((d) => d.provider === "rules" && d.mode === "shadow" && d.site === "tool-gate")).toBe(true);
    expect(body.decisions[0]!.answers).toEqual({ denied: { kind: "noul", value: 1 } }); // most recent first
  });

  it("rejects an unknown site filter", async () => {
    const { app } = makeApp();
    const res = await app.inject({ method: "GET", url: "/api/decisions?site=not-a-site", headers: bearer() });
    expect(res.statusCode).toBe(400);
  });
});
