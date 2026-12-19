import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { FakeAdapter, provisionedOptions } from "@agent-plane/adapters";
import type { AgentSpec, RunSpec } from "@agent-plane/core";
import type { PreviewResponse } from "../../api/src/modules/composer/service.js";
import { loadConfig } from "../../api/src/config.js";
import {
  ALL_REMOTE_GRANTS, CANONICAL_HOST, command, ownerSession, sameOrigin, startRemoteRig, viaProxy,
  type RemoteRig,
} from "../../api/test/helpers/remote-rig.js";

const goal = "plan a floating shelf for the living room";
const token = "FAKE-diy-registry-not-real";
const digest = "sha256:a4c63cff32a6308139514e41ed67ca9ecb4d15d1374bc6fa3f0c4dd01d2c7ec2";

test.use({
  ignoreHTTPSErrors: true,
  launchOptions: {
    args: [`--host-resolver-rules=MAP ${CANONICAL_HOST} 127.0.0.1`, "--no-proxy-server"],
    env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(https?|all)_proxy$/i.test(k))) as Record<string, string>,
  },
});

// Cockpit 14aede5. Fail on source drift before starting the sibling fixture.
function cockpitRoot() {
  if (!process.env.AOS_COCKPIT_ROOT) throw Error("Set AOS_COCKPIT_ROOT to the pinned Cockpit checkout");
  const root = realpathSync(process.env.AOS_COCKPIT_ROOT);
  const files = `package.json package-lock.json installedAgents.ts agentCatalog.mjs agentLaunch.mjs
    agent-kit/index.mjs agents/diy/agent-manifest.json agents/diy/index.mjs agents/diy/skill/SKILL.md
    contracts/installed-agent/v1/agent-manifest.schema.json contracts/registry/v1/registry-snapshot.schema.json
    registryApi.ts bundleRender.ts contextCompile.ts memoryBundles.ts memory.ts memoryGarden.ts
    graphLayout.ts config.ts trending.ts scan/signals.ts tags.ts`;
  const hash = createHash("sha256");
  for (const path of files.split(/\s+/)) {
    hash.update(createHash("sha256").update(readFileSync(join(root, path))).digest("hex") + "  " + path + "\n");
  }
  expect(hash.digest("hex")).toBe("affb43077d38b7bfda46f19633e36c6a8eca4ee4f8ec8f9df057baf66dee303a");
  return root;
}

// Use Cockpit's locked dependencies, real routers and a private store. No dashboard.
const serve = `
  import express from "express";
  import { installedAgents } from "./installedAgents.ts";
  import { registryRouter } from "./registryApi.ts";
  import { bundleHandler, localBundleInputs } from "./bundleRender.ts";
  const installed = installedAgents(process.env.HOME + "/store");
  const app = express().use(express.json()).use("/api/installed-agents", installed.router);
  app.use("/api/v1/registry", registryRouter({
    token: () => process.env.TEST_TOKEN, sources: installed.sources,
    bundle: bundleHandler(() => localBundleInputs({contextDir: process.env.HOME, sources: installed.sources()})),
  }));
  const server = app.listen(0, "127.0.0.1", () => process.send(server.address().port));
  process.on("disconnect", () => server.close());
`;

async function withDIY(paired: boolean, check: (rig: RemoteRig, root: string, cockpit: string) => Promise<void>) {
  const cockpit = cockpitRoot();
  const root = mkdtempSync(join(tmpdir(), "plane-diy-"));
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", serve], {
    cwd: cockpit, env: { HOME: root, TEST_TOKEN: token }, stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const exited = once(child, "exit");
  try {
    const [port] = await Promise.race([
      once(child, "message", { signal: AbortSignal.timeout(10000) }),
      exited.then(([code]) => { throw Error("Cockpit fixture exited before listening, code " + code); }),
    ]);
    expect(port).toBeGreaterThan(0);
    const baseUrl = "http://127.0.0.1:" + port;
    const install = await fetch(baseUrl + "/api/installed-agents/diy/install", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ digest }),
    });
    expect(await install.json()).toEqual({ enabled: true });
    const res = await fetch(baseUrl + "/api/v1/registry/assets", { headers: { authorization: "Bearer " + token } });
    expect(res.headers.get("x-cockpit-registry-version")).toBe("1.1");
    const { assets } = await res.json() as { assets: { id: string; digest: string }[] };
    expect(assets.map(a => a.id).sort()).toEqual(["installed.diy.server", "installed.skill:diy"]);
    const allowlist = assets.filter(a => paired || a.id === "installed.skill:diy").map(({ id, digest }) => ({ id, digest }));

    const repo = join(root, "repo");
    const git = (...args: string[]) => execFileSync("git", args, { env: { HOME: root, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1" } });
    git("init", "-q", repo);
    git("-C", repo, "-c", "user.name=fixture", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "fixture");
    const home = join(root, "plane");
    const { dir } = loadConfig({ AGENT_PLANE_HOME: home });
    const tokenPath = join(root, "token");
    writeFileSync(tokenPath, token, { mode: 0o600 });
    writeFileSync(join(dir, "config.yaml"), JSON.stringify({
      repoAllowlist: [repo], mcp: { repos: { shelf: repo } }, execution: { harnessModes: { single: true } },
      registry: { cockpit: { enabled: true, baseUrl, tokenPath, maxCacheAgeHours: 48 } },
      composer: { enabled: true, requireRevision: true, assets: { allowlist }, policy: { permitAmbient: true } },
    }));
    const grants = [...ALL_REMOTE_GRANTS, "registry.read"].filter(g => paired || g !== "commands.write");
    const rig = await startRemoteRig({ home, grants, limits: { readsPerMinutePerSession: 300 } });
    try {
      await rig.built.registry.syncAll();
      await check(rig, root, cockpit);
    } finally {
      await rig.close();
    }
  } finally {
    child.kill();
    await exited;
    rmSync(root, { recursive: true, force: true });
  }
}

test("a missing server pin excludes the pair and a read-only owner cannot disable DIY", async () => {
  await withDIY(false, async (rig, root) => {
    const session = await ownerSession(rig);
    const cards = await viaProxy(rig, "GET", "/api/installed-agents", sameOrigin(session.cookie));
    expect(JSON.parse(cards.body)).toMatchObject([{ id: "diy", enabled: true, pinned: false }]);
    const denied = await viaProxy(rig, "POST", "/api/installed-agents/diy/disable", command(rig, session), "{}");
    expect(denied.status).toBe(403);
    expect(JSON.parse(readFileSync(join(root, "store/diy/state.json"), "utf8")).enabled).toBe(true);

    const { taskId } = rig.built.tasks.create({ goal, repoPath: join(root, "repo") });
    const preview = await rig.built.app.inject({
      method: "POST", url: `/api/tasks/${taskId}/compose`, headers: rig.bearer(), payload: {},
    });
    expect(preview.statusCode).toBe(200);
    const { decision, specDraft } = preview.json<PreviewResponse>();
    expect(decision.stages.find(s => s.stage === "assets")?.filters).toEqual(expect.arrayContaining([
      expect.objectContaining({ filter: "not_allowlisted", removed: ["installed.diy.server"] }),
      expect.objectContaining({ filter: "missing_requirement", removed: ["installed.skill:diy"] }),
    ]));
    expect(specDraft?.assets).toMatchObject({ skills: [], mcp_servers: [] });
    expect(rig.db.prepare("SELECT id FROM runs").all()).toHaveLength(0);
  });
});

function invoke(profile: NonNullable<RunSpec["profile"]>, root: string, cockpit: string) {
  const servers = Object.values(provisionedOptions(profile).mcpServers ?? {});
  const args = [join(cockpit, "agentLaunch.mjs"), join(root, "store/diy"), digest];
  expect(servers).toEqual([{ type: "stdio", command: process.execPath, args, env: { AOS_RUN_PROFILE: profile.root } }]);
  const server = servers[0]!;
  if (server.type !== "stdio") throw Error("Expected stdio");
  const input = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "diy.plan_project", arguments: { title: goal } } }) + "\n";
  const output = execFileSync(server.command, server.args, { cwd: root, env: server.env, input, timeout: 5000 });
  const { result } = JSON.parse(output.toString());
  const text: string = result.content[0].text;
  expect(JSON.parse(text)).toEqual(result.structuredContent);
  expect(result.structuredContent).toMatchObject({ type: "project-plan", data: { title: goal, totalCents: 4800 } });
  return text;
}

test("a private mission renders the paired DIY server's project plan after reload", async ({ page }) => {
  await withDIY(true, async (rig, root, cockpit) => {
    const adapter = rig.built.registry.adapter("fake-claude");
    if (!(adapter instanceof FakeAdapter)) throw Error("Only fake execution is allowed");
    const start = adapter.start.bind(adapter);
    const events = adapter.events.bind(adapter);
    let profile: RunSpec["profile"];
    const replies: string[] = [];
    let toolError: unknown;
    adapter.start = async run => {
      profile = run.profile;
      return start(run);
    };
    // Stand in for the model's tool choice and verbatim final reply. Only the
    // actual provisioned launch options can supply the profile and paired skill.
    adapter.events = async function* (handle) {
      for await (const event of events(handle)) {
        if (event.type === "run.ended" && event.payload?.ok === true) {
          if (!profile) throw Error("Missing run profile");
          try {
            const text = invoke(profile, root, cockpit);
            replies.push(text);
            yield { ...event, type: "message" as const, summary: "DIY plan", payload: { text } };
          } catch (error) {
            toolError = error;
            throw error;
          }
        }
        yield event;
      }
    };

    await page.goto(rig.canonicalOrigin + "/#/apps");
    await page.getByRole("button", { name: "Sign in with Google" }).click();
    const app = page.getByRole("article", { name: "DIY Agent" });
    await expect(app).toContainText("6 tools · local only");
    await expect(app).toContainText("Runs on: Claude Code");
    await expect(app).toContainText("Enabled · Pinned");
    // Give each registry observation a distinct time on the rig’s frozen clock.
    rig.clock.now = new Date(rig.clock.now.getTime() + 1000);
    await app.getByRole("button", { name: "Disable" }).click();
    await expect(app).toContainText("Disabled · Pinned");
    rig.clock.now = new Date(rig.clock.now.getTime() + 1000);
    await app.getByRole("button", { name: "Enable" }).click();
    await expect(app).toContainText("Enabled · Pinned");
    await page.goto(rig.canonicalOrigin + "/#/shell");
    const shell = page.getByRole("form", { name: "Command" });
    await shell.getByRole("button", { name: "Composer options" }).click();
    await shell.getByRole("combobox", { name: "Repository" }).selectOption("shelf");
    await shell.getByRole("textbox").fill(goal);
    await shell.getByRole("textbox").press("Enter");
    await expect.poll(() => {
      if (toolError) throw toolError;
      return rig.built.tasks.list()[0]?.state;
    }).toBe("COMPLETED");
    expect(replies).toHaveLength(1);
    expect(existsSync(profile!.root)).toBe(false);
    const tasks = rig.built.tasks.list();
    expect(tasks).toMatchObject([{ goal }]);
    const rows = rig.db.prepare("SELECT id, task_id, composition_revision_id FROM runs").all() as
      { id: string; task_id: string; composition_revision_id: string }[];
    expect(rows).toMatchObject([{ task_id: tasks[0]!.id }]);
    const row = rig.db.prepare("SELECT spec_json FROM agent_specs WHERE composition_revision_id=?")
      .get(rows[0]!.composition_revision_id) as { spec_json: string };
    const spec = JSON.parse(row.spec_json) as AgentSpec;
    expect(spec.assets.skills.map(s => s.id)).toEqual(["installed.skill:diy"]);
    expect(spec.assets.mcp_servers.map(s => s.id)).toEqual(["installed.diy.server"]);
    const history = rig.db.prepare("SELECT type, payload FROM events WHERE run_id=?").all(rows[0]!.id) as { type: string; payload: string }[];
    expect(history.filter(e => e.type === "provisioning.verified")).toHaveLength(1);
    expect(history.filter(e => e.type === "message").map(e => JSON.parse(e.payload)?.text)).toContain(replies[0]);
    expect(JSON.stringify(history)).not.toContain(token);
    await expect(page).toHaveURL(rig.canonicalOrigin + "/#/shell/" + tasks[0]!.id);
    await page.reload();
    await expect(page.locator(".mission-conversation")).toContainText("Uses: DIY");
    const plan = page.getByRole("article", { name: "Project plan" });
    await expect(plan).toContainText(goal);
    await expect(plan).toContainText("$48.00");
    await expect(plan).toContainText("Finished shelf board");
    await page.close();
  });
});
