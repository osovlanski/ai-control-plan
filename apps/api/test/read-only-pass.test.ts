/**
 * Read-only pass S1 (docs/security/read-only-pass-proposal.md): shadow records only.
 *
 * What must hold: `off` records nothing; `shadow` records one row per pre-exec call with a fixed
 * reason and no command text, and never changes the tool gate's verdict; `applied` is refused at
 * load; the lane preconditions, realpath, `.git` and budget checks each produce their own reason;
 * the kill file stops recording without a restart; the routes serve counts and the review list
 * under their own capabilities.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveFloorGate, toolGateFloorHits } from "@agent-plane/core";
import { loadConfig, type ResolvedConfig } from "../src/config.js";
import { openDb, type Db } from "../src/db/index.js";
import { CheckpointService } from "../src/modules/checkpoint.js";
import { buildHarnessComposition } from "../src/modules/harness/composition.js";
import type { ToolGateInput } from "../src/modules/harness/session-runner.js";
import { READ_ONLY_PASS_BUDGET, READ_ONLY_PASS_KILL_FILE, ReadOnlyPassShadow, readOnlyPassReview, readOnlyPassSummary } from "../src/modules/read-only-pass.js";
import { Registry } from "../src/modules/registry.js";
import { TaskEventBus } from "../src/modules/sse.js";
import { TaskStore } from "../src/modules/tasks.js";

let dir: string;
let db: Db;
let wt: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ro-pass-"));
  db = openDb(join(dir, "t.db"));
  wt = join(dir, "wt");
  mkdirSync(join(wt, "src"), { recursive: true });
  writeFileSync(join(wt, ".git"), "gitdir: /repo/.git/worktrees/AG-1\n");
  writeFileSync(join(wt, "src", "a.ts"), "x");
  db.prepare("INSERT INTO assistants (id, provider) VALUES ('claude','anthropic'), ('codex','openai')").run();
  db.prepare("INSERT INTO tasks (id, goal, envelope, created_at, updated_at, run_as) VALUES ('AG-1','g','{}','t','t','agent'), ('AG-2','g','{}','t','t',NULL)").run();
  db.prepare("INSERT INTO runs (id, task_id, assistant_id, state, started_at) VALUES ('s-agent','AG-1','claude','ACTIVE','t'), ('s-plane','AG-2','claude','ACTIVE','t'), ('s-codex','AG-1','codex','ACTIVE','t')").run();
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const shadow = (over: Partial<ConstructorParameters<typeof ReadOnlyPassShadow>[0]> = {}) =>
  new ReadOnlyPassShadow({
    db,
    workspaceDir: dir,
    taskOfSession: (sid) => (db.prepare("SELECT task_id FROM runs WHERE id = ?").get(sid) as { task_id?: string } | undefined)?.task_id,
    assistantOfSession: (sid) => (db.prepare("SELECT assistant_id FROM runs WHERE id = ?").get(sid) as { assistant_id?: string } | undefined)?.assistant_id,
    isClaudeAssistant: (id) => id === "claude",
    binaryOk: () => true,
    ...over,
  });

const call = (commandText: string, over: Partial<Parameters<ReadOnlyPassShadow["observe"]>[0]> = {}) => ({
  hook: "pre-exec" as const,
  sessionId: "s-agent",
  providerRequestId: "apr_1",
  toolName: "Bash",
  commandText,
  shell: true,
  approvalMode: "prompt-on-escalation",
  worktreePath: wt,
  repoPath: "/repo",
  ...over,
});

const rows = () =>
  db.prepare("SELECT session_id, task_id, provider_request_id, mode, verdict, reason, spec_ids, tool_name, command_sha256, canonical_sha256 FROM read_only_pass_records ORDER BY id").all() as Array<
    Record<string, string | null>
  >;

describe("read-only pass shadow: verdicts and reasons", () => {
  it("a read-only command on the agent lane records read-only, with both hashes and no command text", () => {
    expect(shadow().observe(call("git status -sb && cat src/a.ts"))).toEqual({ verdict: "read-only", reason: "ok", specIds: ["cat", "git-status"] });
    const [r] = rows();
    expect(r).toMatchObject({ session_id: "s-agent", task_id: "AG-1", provider_request_id: "apr_1", mode: "shadow", verdict: "read-only", reason: "ok", tool_name: "Bash" });
    expect(r!.command_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(r!.canonical_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(rows())).not.toContain("src/a.ts");
  });

  it("a write records not-read-only with the classifier's reason", () => {
    expect(shadow().observe(call("git reset --hard"))).toMatchObject({ verdict: "not-read-only", reason: "unknown-subcommand" });
    expect(rows()[0]!.canonical_sha256).toBeNull();
  });

  const preconditions: Array<[string, Partial<Parameters<ReadOnlyPassShadow["observe"]>[0]>, string]> = [
    ["the plane lane", { sessionId: "s-plane" }, "plane-lane"],
    ["a non-Claude adapter", { sessionId: "s-codex" }, "adapter"],
    ["auto-approve", { approvalMode: "auto-approve" }, "approval-mode"],
    ["a scratch task (no repository)", { repoPath: undefined }, "no-worktree"],
    ["a missing worktree", { worktreePath: "/nonexistent/ro-pass/wt" }, "no-worktree"],
  ];
  for (const [name, over, reason] of preconditions) {
    it(`${name} records precondition: ${reason}`, () => {
      expect(shadow().observe(call("git status", over))).toMatchObject({ verdict: "precondition", reason });
    });
  }

  it("a non-Bash tool records precondition: not-shell", () => {
    expect(shadow().observe(call("{}", { toolName: "Write", shell: false }))).toMatchObject({ verdict: "precondition", reason: "not-shell" });
  });

  it("a committed symlink out of the worktree records path-outside-worktree", () => {
    mkdirSync(join(dir, "secret"));
    writeFileSync(join(dir, "secret", "token"), "FAKE-token-not-real");
    symlinkSync(join(dir, "secret", "token"), join(wt, "link"));
    expect(shadow().observe(call("cat link"))).toMatchObject({ verdict: "precondition", reason: "path-outside-worktree" });
    symlinkSync(join(dir, "secret"), join(wt, "dirlink"));
    expect(shadow().observe(call("cat dirlink/new-file"))).toMatchObject({ verdict: "precondition", reason: "path-outside-worktree" });
  });

  it("a path that does not exist yet is checked through its nearest parent", () => {
    expect(shadow().observe(call("cat src/missing.ts"))).toMatchObject({ verdict: "read-only" });
  });

  it("a worktree whose .git is a directory (an agent-made git dir) records git-dir for git, not for cat", () => {
    rmSync(join(wt, ".git"));
    mkdirSync(join(wt, ".git"));
    expect(shadow().observe(call("git status"))).toMatchObject({ verdict: "precondition", reason: "git-dir" });
    expect(shadow().observe(call("cat src/a.ts"))).toMatchObject({ verdict: "read-only" });
  });

  it("a binary that is not root-owned or is writable records binary", () => {
    expect(shadow({ binaryOk: (p) => p !== "/usr/bin/cat" }).observe(call("cat src/a.ts"))).toMatchObject({ verdict: "precondition", reason: "binary" });
    expect(shadow({ binaryOk: (p) => p !== "/usr/bin/env" }).observe(call("git status"))).toMatchObject({ verdict: "precondition", reason: "binary" });
  });

  it("the per-window budget turns further would-pass calls into precondition: budget", () => {
    let t = Date.parse("2030-01-01T00:00:00Z");
    const s = shadow({ now: () => new Date(t) });
    for (let i = 0; i < READ_ONLY_PASS_BUDGET.perWindow; i += 1) expect(s.observe(call("pwd"))!.verdict).toBe("read-only");
    expect(s.observe(call("pwd"))).toMatchObject({ verdict: "precondition", reason: "budget" });
    t += READ_ONLY_PASS_BUDGET.windowMs + 1;
    expect(s.observe(call("pwd"))!.verdict).toBe("read-only");
  });

  it("post-start is never recorded", () => {
    expect(shadow().observe(call("git status", { hook: "post-start" }))).toBeUndefined();
    expect(rows()).toHaveLength(0);
  });

  it("the kill file stops recording at once, and removing it resumes", () => {
    const s = shadow();
    writeFileSync(join(dir, READ_ONLY_PASS_KILL_FILE), "");
    expect(s.killed()).toBe(true);
    expect(s.observe(call("git status"))).toBeUndefined();
    rmSync(join(dir, READ_ONLY_PASS_KILL_FILE));
    expect(s.observe(call("git status"))).toMatchObject({ verdict: "read-only" });
    expect(rows()).toHaveLength(1);
  });
});

describe("read-only pass: config", () => {
  const load = (yaml: string): ResolvedConfig => {
    const home = mkdtempSync(join(dir, "home-"));
    mkdirSync(join(home, "personal"));
    writeFileSync(join(home, "personal", "config.yaml"), yaml);
    return loadConfig({ AGENT_PLANE_HOME: home });
  };
  it("defaults to off", () => {
    expect(load("{}\n").decisions.readOnlyPass).toEqual({ mode: "off" });
  });
  it("accepts shadow", () => {
    expect(load("decisions:\n  readOnlyPass:\n    mode: shadow\n").decisions.readOnlyPass).toEqual({ mode: "shadow" });
  });
  it("refuses applied, naming the owner decision", () => {
    expect(() => load("decisions:\n  readOnlyPass:\n    mode: applied\n")).toThrow(/applied is not built .*D1/);
  });
  it("refuses any other value and a non-mapping", () => {
    expect(() => load("decisions:\n  readOnlyPass:\n    mode: on\n")).toThrow(/must be off \| shadow/);
    expect(() => load("decisions:\n  readOnlyPass: shadow\n")).toThrow(/must be a mapping/);
  });
});

describe("read-only pass: composition wiring", () => {
  const compose = (mode: "off" | "shadow") => {
    const config = loadConfig({ AGENT_PLANE_HOME: join(dir, `home-${mode}`) });
    config.decisions.readOnlyPass.mode = mode;
    config.assistants = { claude: { provider: "anthropic" } } as ResolvedConfig["assistants"];
    const tasks = new TaskStore(db);
    const warnings: string[] = [];
    const composed = buildHarnessComposition({
      db,
      config,
      tasks,
      bus: new TaskEventBus(),
      checkpoints: new CheckpointService(db, tasks),
      registry: new Registry(db, config),
      onError: () => {},
      onWarning: (m) => warnings.push(m),
    });
    return { composed, config, warnings };
  };
  const input = (commandText: string, over: Partial<ToolGateInput> = {}): ToolGateInput => ({
    hook: "pre-exec",
    toolName: "Bash",
    commandText,
    shell: true,
    approvalMode: "prompt-on-escalation",
    worktreePath: wt,
    repoPath: "/repo",
    sessionId: "s-agent",
    providerRequestId: "apr_9",
    ...over,
  });

  it("shadow records a row per pre-exec call and returns exactly the floors' verdict", async () => {
    const { composed } = compose("shadow");
    for (const c of ["git status", "git reset --hard", "cat src/a.ts", "rm -rf src"]) {
      const verdict = await composed.toolGate.evaluate(input(c));
      const floors = resolveFloorGate({
        rulesDenied: false,
        approvalMode: "prompt-on-escalation",
        hits: toolGateFloorHits({ toolName: "Bash", commandText: c, worktreePath: wt, shell: true, mcpTools: {} }),
      });
      expect(verdict).toEqual(floors);
    }
    expect(rows().map((r) => r.verdict)).toEqual(expect.arrayContaining(["not-read-only"]));
    expect(rows()).toHaveLength(4);
    // On this test box /usr/bin binaries may or may not be root-owned; the verdict is either way a row.
    expect(rows().every((r) => r.provider_request_id === "apr_9")).toBe(true);
  });

  it("post-start evaluations record nothing", async () => {
    const { composed } = compose("shadow");
    await composed.toolGate.evaluate(input("git status", { hook: "post-start" }));
    expect(rows()).toHaveLength(0);
  });

  it("off records nothing", async () => {
    const { composed } = compose("off");
    await composed.toolGate.evaluate(input("git status"));
    expect(rows()).toHaveLength(0);
  });

  it("a failing record write is a warning and leaves the gate verdict alone", async () => {
    const { composed, warnings } = compose("shadow");
    db.exec("DROP TABLE read_only_pass_records");
    const verdict = await composed.toolGate.evaluate(input("git status"));
    expect(verdict.outcome).toBe("auto-approve");
    expect(warnings.some((w) => /read-only pass shadow record failed/.test(w))).toBe(true);
  });
});

describe("read-only pass: summary and review reads", () => {
  it("counts by verdict, reason and spec, and joins the persisted command for review", () => {
    const s = shadow();
    db.prepare("INSERT INTO events (run_id, seq, ts, type, summary, payload) VALUES ('s-agent', 1, 't', 'approval.requested', 'Allow Bash?', ?)").run(
      JSON.stringify({ requestId: "apr_1", tool: "Bash", input: { command: "git status -sb" } }),
    );
    s.observe(call("git status -sb"));
    s.observe(call("git push", { providerRequestId: "apr_2" }));
    s.observe(call("git status", { sessionId: "s-plane", providerRequestId: "apr_3" }));
    const summary = readOnlyPassSummary(db, { mode: "shadow", killed: false });
    expect(summary).toMatchObject({
      mode: "shadow",
      total: 3,
      sessions: 2,
      byVerdict: { "read-only": 1, "not-read-only": 1, precondition: 1 },
      byReason: { "read-only:ok": 1, "not-read-only:unknown-subcommand": 1, "precondition:plane-lane": 1 },
      bySpec: { "git-status": 1 },
    });
    const review = readOnlyPassReview(db, { verdict: "read-only", limit: 10 });
    expect(review).toEqual([expect.objectContaining({ sessionId: "s-agent", specIds: ["git-status"], command: "git status -sb" })]);
    expect(readOnlyPassReview(db, { verdict: "not-read-only", limit: 10 })[0]).toMatchObject({ reason: "unknown-subcommand", command: null });
  });
});
