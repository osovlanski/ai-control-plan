import { computeAssetDigest, computeSnapshotDigest, validateSnapshot } from "../src/registry-contract.js";
import { bootRig, SKILL_BODY } from "./helpers/composer-cockpit.js";
import { expect, it, vi } from "vitest";
import { reviewedAgentForAsset, type AssistantId, type RegistryAsset, type Schedule } from "@agent-plane/core";
import { AdmissionBlocked } from "../src/modules/task-admission.js";
import { openDb } from "../src/db/index.js";
import { AppApprovals } from "../src/modules/app-approvals.js";
import type { RegistryFederation } from "../src/modules/registry-federation.js";
import { availableApps, installedAppCards, installedAsset, installedPairs, reconcileAgentSchedules } from "../src/modules/installed-agents.js";

const digest = "sha256:" + "a".repeat(64);
function fixture(effect: string, packageDigest = digest, id = "diy", cron = "0 9 * * *") {
  const pair = {
    packageDigest, skillId:"installed.skill:" + id, serverId:"installed." + id + ".server",
    manifest: {id,name:"DIY",version:"1.0.0",intentTags:["floating shelf"],
      tools:[{name:id + ".plan",effect,description:"Plan",examples:[],params:{type:"object",properties:{}}}],
      settings:{},secretRefs:[],storage:{engine:"sqlite",migrations:[]},askFirst:[],
      schedules:[{cron,prompt:"Review DIY projects"}],surfaces:[]},
  };
  return [pair.skillId,pair.serverId].map((assetId,i): RegistryAsset => ({
    id:assetId, digest, kind:i ? "mcp_server" : "skill",nativeKind:"installed-agent",installedAgent:pair,
    enabled:true,installedAt:"2026-12-18T10:00:00Z",name:"DIY",description:"Plan",tags:[],targets:[],
    compatibility:{assistants:["claude"]},requirements:{secretRefs:[]},conflicts:[],lineage:{origin:"library"},
    ...(i ? {mcp:{transport:"stdio",command:"node",args:[packageDigest],env:{}}} : {}),
  }));
}
it.each(["spend","external_write","send"])("retains the approval floor for %s with empty askFirst", effect => {
  const assets = fixture(effect);
  const pairs = installedPairs(assets);
  expect(installedAsset(assets[0]!,pairs,true)).toMatchObject({installed:{needsApproval:true}});
  expect(installedAsset(assets[0]!,pairs,false)).toEqual({enabled:false});
  expect(installedPairs(assets.slice(1)).size).toBe(0);
});
it("creates a reviewed schedule once, paused, and disables it on removal", () => {
  const assets = fixture("read");
  const rows: Schedule[] = [];
  const sync = (snapshot: RegistryAsset[]) => reconcileAgentSchedules(snapshot, {
    list:()=>rows,
    create:input=>{
      const row: Schedule = {schemaVersion:1, scheduleId:"s", kind:"user",
        intent:{goal:input.goal, constraints:input.constraints ?? [], profile:"auto"},
        enabled:input.enabled ?? true, cron:input.cron, timezone:input.timezone, overlap:"skip",
        catchUpWindowMinutes:1440, createdAt:"", updatedAt:"", queuedCount:0};
      rows.push(row);
      return row;
    },
    update:(_id,patch)=>Object.assign(rows[0]!,patch),
  },assets,"Asia/Jerusalem");
  sync(assets);
  sync(assets);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({enabled:false,cron:"0 9 * * *"});
  rows[0]!.enabled = true;
  sync([]);
  expect(rows[0]!.enabled).toBe(false);
});

it("reads a manifest's 08:30 on Sunday in the workspace's zone, across both clock changes of 2027, and leaves user schedules alone", async () => {
  let instant = "2027-03-15T00:00:00Z";
  const rig = await bootRig({ now: () => new Date(instant) });
  try {
    const { schedules } = rig.built.scheduler;
    const mine = schedules.create({ goal: "mine", cron: "30 8 * * 0", timezone: "UTC" });
    const assets = fixture("read", digest, "diy", "30 8 * * 0");
    const sync = () => reconcileAgentSchedules(assets, schedules, assets, rig.config.scheduling!.timezone);
    sync(); sync();
    const made = schedules.list().filter(s => s.scheduleId !== mine.scheduleId);
    expect(made).toMatchObject([{ enabled: false, cron: "30 8 * * 0", timezone: "Asia/Jerusalem" }]);
    // Israel is on UTC+2 until Friday 26 March 2027 and again from Sunday 31 October 2027 at 02:00.
    for (const [now, next] of [
      ["2027-03-15T00:00:00Z", "2027-03-21T06:30:00.000Z"], ["2027-03-22T00:00:00Z", "2027-03-28T05:30:00.000Z"],
      ["2027-10-18T00:00:00Z", "2027-10-24T05:30:00.000Z"], ["2027-10-25T00:00:00Z", "2027-10-31T06:30:00.000Z"],
    ] as const) {
      instant = now;
      const { nextFireAt } = schedules.update(made[0]!.scheduleId, { enabled: true });
      expect(nextFireAt).toBe(next);
      expect(new Date(nextFireAt!).toLocaleString("en-GB", { timeZone: "Asia/Jerusalem", weekday: "short", hour: "2-digit", minute: "2-digit" })).toMatch(/Sun.*08:30/);
    }
    expect(schedules.list().find(s => s.scheduleId === mine.scheduleId)).toEqual(mine);
  } finally { await rig.close(); }
});

it("adds no schedule while the workspace is held, and still disables a removed one", () => {
  const assets = fixture("read");
  const old = {scheduleId:"old",enabled:true,intent:{constraints:["Installed agent schedule gone 1 0"]}} as unknown as Schedule;
  const created: unknown[] = [];
  const schedules = {list:()=>[old], create:(input: unknown)=>{ created.push(input); return old; }, update:(_id: string,patch: object)=>Object.assign(old,patch)};
  reconcileAgentSchedules(assets, schedules, assets, "UTC", () => { throw new AdmissionBlocked(); });
  expect([created, old.enabled]).toEqual([[], false]);
  expect(() => reconcileAgentSchedules(assets, schedules, assets, "UTC", () => { throw new Error("disk"); })).toThrow("disk");
});

it("requires a needs-you decision even with auto approval, and preserves blocks", async () => {
  const { toolPolicyGuard } = await import("../src/modules/harness/guards.js");
  const snapshot = {policy:{approval:{mode:"auto-approve"}}} as Parameters<typeof toolPolicyGuard>[0];
  const event = {type:"approval.requested",payload:{installedAgentReview:true},summary:"Review",
    runId:"run" as never,ts:"2026-12-18T10:00:00Z"} as const;
  expect(toolPolicyGuard(snapshot,{kind:"event",atMs:0,event}).action).toBe("pause");
  expect(toolPolicyGuard(snapshot,{kind:"event",atMs:0,event,gate:{outcome:"block",reason:"deny"}}).action).toBe("cancel");
});

it("projects one card per complete pair with support and both exact pins", () => {
  const assets = fixture("read");
  const harnesses = ["claude-code", "codex"] as const;
  expect(installedAppCards(assets, assets, harnesses)).toEqual([{
    id: "diy", name: "DIY", version: "1.0.0", packageDigest: digest, enabled: true, pinned: true,
    runtimes: ["claude-code"], effects: ["read"], toolCount: 1,
  }]);
  const disabled = assets.map(asset => ({ ...asset, enabled: false }));
  expect(installedAppCards(disabled, assets.slice(0, 1), harnesses))
    .toMatchObject([{ enabled: false, pinned: false }]);
  expect(installedAppCards(assets.slice(0, 1), assets, harnesses)).toEqual([]);
});

it.each(["diy", "zuzim", "career"])("advertises Codex only for the reviewed local release of %s", id => {
  const reviewed = reviewedAgentForAsset("installed.skill:" + id)!;
  const runtimes = (effect: string, pin: string) => {
    const assets = fixture(effect, pin, id).map(a => ({ ...a, compatibility: {assistants:["codex"]} }));
    return installedAppCards(assets, assets, ["codex"])[0]!.runtimes;
  };
  expect(runtimes("read", reviewed.packageDigest)).toEqual(id === "diy" ? [] : ["codex"]);
  expect(runtimes("read", digest)).toEqual([]);
  expect(runtimes("send", reviewed.packageDigest)).toEqual([]);
});

it.each(["the settings file", "an approval"])("omits both uncallable DIY assets pinned by %s on a strict profiled Codex route without launching a provider", async from => {
  const reviewed = "sha256:a4c63cff32a6308139514e41ed67ca9ecb4d15d1374bc6fa3f0c4dd01d2c7ec2";
  const skillDigest = computeAssetDigest([{ path: "SKILL.md", bytes: Buffer.from(SKILL_BODY) }]);
  const assets = fixture("read", reviewed).sort((a, b) => a.id.localeCompare(b.id)).map(asset => ({
    ...asset, digest: asset.kind === "skill" ? skillDigest : asset.digest, compatibility: { assistants: ["codex"] },
  }));
  const id = "fixture-codex" as AssistantId;
  const rig = await bootRig({
    assistants: { [id]: { provider: "openai", options: { profiledCodex: true } } },
    extraAssets: assets,
    configure: c => {
      c.policy.approvalMode = "prompt-on-escalation";
      c.composer.policy.permitAmbient = false;
      c.composer.policy.permitPartial = false;
      c.composer.assets.allowlist = from === "an approval" ? [] : assets.map(({ id, digest }) => ({ id, digest }));
    },
  });
  try {
    if (from === "an approval") expect(rig.built.appApprovals.approve(assets, "diy", reviewed, "itay")).toBe(true);
    const adapter = rig.built.registry.adapter(id);
    const manifest = await adapter.describe();
    // Supply only the fake login observation. Provisioning and relay come from the real descriptor.
    vi.spyOn(adapter, "describe").mockResolvedValue({ ...manifest, core: { ...manifest.core, auth: { state: "ok", account: "fixture" } } });
    await rig.built.registry.sync(id);
    const { taskId } = rig.built.tasks.create({ goal: "Plan a floating shelf", repoPath: rig.repo });
    expect(rig.built.orchestrator.routeTask(taskId, "intake").explanation.chosen).toBe(id);
    const preview = await rig.built.app.inject({ method: "POST", url: `/api/tasks/${taskId}/compose`, headers: rig.auth(), payload: {} });
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.json()).toMatchObject({ outcome: { status: "composed" }, specDraft: {
      harness: "codex",
      assets: { skills: [], mcp_servers: [] },
    } });
    const required = rig.built.tasks.create({ goal: "Plan a shelf", repoPath: rig.repo, requirements: { appId: "diy" } });
    expect(rig.built.orchestrator.routeTask(required.taskId, "intake").explanation.chosen).toBeFalsy();
    const noRepo = rig.built.tasks.create({ goal: "Explain a shelf" });
    expect(rig.built.orchestrator.routeTask(noRepo.taskId, "intake").explanation.chosen).toBeFalsy();
  } finally {
    vi.restoreAllMocks();
    await rig.built.orchestrator.shutdown();
    await rig.close();
  }
});

it("reads Hebrew intent tags through the Registry snapshot, and keeps tool names ASCII", () => {
  const withManifest = (change: object) => fixture("read").map(asset => {
    const pair = asset.installedAgent as { manifest: object };
    return { ...asset, tags: ["shelf", "מדף"], installedAgent: { ...pair, manifest: { ...pair.manifest, ...change } } };
  }).sort((a, b) => (a.id < b.id ? -1 : 1));
  const hebrew = withManifest({ intentTags: ["מדף", "shelf"] });
  const snapshot = { schemaVersion: "1.1", generatedAt: "2026-12-29T10:00:00Z", assets: hebrew };
  expect(validateSnapshot({ ...snapshot, snapshotDigest: computeSnapshotDigest(hebrew) })).toMatchObject({ ok: true });
  expect(installedAsset(hebrew[0]!, installedPairs(hebrew), true)).toMatchObject({ tags: ["מדף", "shelf"] });
  for (const bad of [{ intentTags: ["מַדָּף"] }, { tools: [{ name: "diy.מדף", effect: "read", description: "Plan", examples: [], params: { type: "object", properties: {} } }] }])
    expect(installedPairs(withManifest(bad)).size).toBe(0);
});

const other = "sha256:" + "b".repeat(64);
const manifestOf = (assets: RegistryAsset[]) => (assets[0]!.installedAgent as { manifest: Record<string, unknown> }).manifest;

it("keeps one approved version per app beside the settings file, and refuses a package the registry does not hold", () => {
  const db = openDb(":memory:");
  const approvals = new AppApprovals(db, () => [{ id: "claude-skills:x", digest }], () => new Date("2026-12-30T10:00:00Z"));
  const first = fixture("read"), second = fixture("read", other).map(a => ({ ...a, digest: other }));
  expect(approvals.pins()).toEqual([{ id: "claude-skills:x", digest }]);
  expect(approvals.approve(first, "diy", other, "itay")).toBe(false);
  expect(approvals.approve(first, "zuzim", digest, "itay")).toBe(false);
  expect(approvals.approve(first, "diy", digest, "itay")).toBe(true);
  expect(installedAppCards(first, approvals.pins(), [])).toMatchObject([{ pinned: true }]);
  // A new version is not covered by the approval of the old one, and replaces it once approved.
  expect(installedAppCards(second, approvals.pins(), [])).toMatchObject([{ pinned: false }]);
  expect(approvals.approve(second, "diy", other, "itay")).toBe(true);
  expect(approvals.pins()).toEqual([{ id: "claude-skills:x", digest }, { id: "installed.skill:diy", digest: other }, { id: "installed.diy.server", digest: other }]);
  expect(db.prepare("SELECT app_id, version, package_digest, approved_by FROM app_approvals ORDER BY id").all()).toEqual([
    { app_id: "diy", version: "1.0.0", package_digest: digest, approved_by: "itay" }, { app_id: "diy", version: "1.0.0", package_digest: other, approved_by: "itay" }]);
  db.close();
});

it("lists only what can be installed, and leaves out an entry it cannot vouch for", () => {
  const manifest = { ...manifestOf(fixture("write_local")), secretRefs: [{ type: "env", name: "DIY_KEY" }] };
  const app = { id: "diy", name: "DIY", version: "1.0.0", packageDigest: digest, toolCount: 1, effects: ["write_local"], secrets: [{ type: "env", name: "DIY_KEY" }], schedules: 1, update: false };
  expect(availableApps([{ manifest, digest, enabled: null }])).toEqual([app]);
  expect(availableApps([{ manifest, digest: other, enabled: null, installedDigest: digest }])).toEqual([{ ...app, packageDigest: other, update: true }]);
  expect(availableApps([{ manifest, digest, enabled: true }, { manifest, digest, enabled: false }, { manifest, digest: "x", enabled: null }, { manifest: { id: "diy" }, digest, enabled: null }, null,
    { manifest: { ...manifest, tools: [{ ...(manifest as unknown as { tools: object[] }).tools[0], name: "zuzim.plan" }] }, digest, enabled: null }])).toEqual([]);
  expect(availableApps({ error: "Package unavailable" })).toEqual([]);
});

it("installs and approves the version that was shown, and nothing when it changed or Cockpit refuses", async () => {
  const assets = fixture("read");
  let served: RegistryAsset[] = [];
  const registryFederation = { read: () => ({ enabled: true, stale: false, snapshotDigest: digest, assets: served }), sync: async () => ({ ok: true }), recentChanges: () => [] } as unknown as RegistryFederation;
  const rig = await bootRig({ serverDeps: { registryFederation } });
  const sent: Array<{ path: string; body: unknown }> = [];
  let refuse = false;
  vi.stubGlobal("fetch", vi.fn(async (url: URL, init?: RequestInit) => {
    if (init?.method !== "POST") return Response.json([{ manifest: manifestOf(assets), digest, enabled: null }]);
    sent.push({ path: url.pathname, body: JSON.parse(init.body as string) });
    if (refuse) return Response.json({ error: "Agent change rejected" }, { status: 409 });
    served = assets;
    return Response.json({ enabled: true });
  }));
  try {
    const call = (action: string, packageDigest?: unknown) => rig.built.app.inject({ method: "POST", url: `/api/installed-agents/diy/${action}`, headers: rig.auth(), payload: { packageDigest } });
    const cards = async () => (await rig.built.app.inject({ url: "/api/installed-agents", headers: rig.auth() })).json() as unknown;
    expect((await rig.built.app.inject({ url: "/api/installed-agents/available", headers: rig.auth() })).json()).toMatchObject([{ id: "diy", packageDigest: digest, update: false }]);
    expect((await call("install")).statusCode).toBe(400);
    expect((await call("install", other)).statusCode).toBe(409);
    expect((await call("approve", digest)).statusCode).toBe(409);
    refuse = true;
    expect((await call("install", digest)).statusCode).toBe(502);
    expect(rig.built.appApprovals.pins().some(pin => pin.id.startsWith("installed."))).toBe(false);
    refuse = false; sent.length = 0;
    expect((await call("install", digest)).json()).toEqual({ ok: true });
    expect(sent).toEqual([{ path: "/api/installed-agents/diy/install", body: { digest, secretRefs: [] } }]);
    expect(await cards()).toMatchObject([{ id: "diy", enabled: true, pinned: true }]);
    // The schedule it brings is there at once, and paused.
    expect(rig.built.scheduler.schedules.list()).toMatchObject([{ enabled: false, cron: "0 9 * * *" }]);
    // The same package after a change on the server is a version nobody approved, until it is approved.
    served = fixture("read", other);
    expect((await call("approve", digest)).statusCode).toBe(409);
    expect((await call("approve", other)).json()).toEqual({ ok: true });
  } finally {
    vi.unstubAllGlobals();
    await rig.built.orchestrator.shutdown();
    await rig.close();
  }
});
