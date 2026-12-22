import { expect, it } from "vitest";
import type { RegistryAsset, Schedule } from "@agent-plane/core";
import { AdmissionBlocked } from "../src/modules/task-admission.js";
import { installedAppCards, installedAsset, installedPairs, reconcileAgentSchedules } from "../src/modules/installed-agents.js";

const digest = "sha256:" + "a".repeat(64);
function fixture(effect: string) {
  const pair = {
    packageDigest: digest, skillId:"installed.skill:diy", serverId:"installed.diy.server",
    manifest: {id:"diy",name:"DIY",version:"1.0.0",intentTags:["floating shelf"],
      tools:[{name:"diy.plan",effect,description:"Plan",examples:[],params:{type:"object",properties:{}}}],
      settings:{},secretRefs:[],storage:{engine:"sqlite",migrations:[]},askFirst:[],
      schedules:[{cron:"0 9 * * *",prompt:"Review DIY projects"}],surfaces:[]},
  };
  return [pair.skillId,pair.serverId].map((id,i): RegistryAsset => ({
    id, digest, kind:i ? "mcp_server" : "skill",nativeKind:"installed-agent",installedAgent:pair,
    enabled:true,installedAt:"2026-12-18T10:00:00Z",name:"DIY",description:"Plan",tags:[],targets:[],
    compatibility:{assistants:["claude"]},requirements:{secretRefs:[]},conflicts:[],lineage:{origin:"library"},
    ...(i ? {mcp:{transport:"stdio",command:"node",args:[digest],env:{}}} : {}),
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
  },assets);
  sync(assets);
  sync(assets);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({enabled:false,cron:"0 9 * * *"});
  rows[0]!.enabled = true;
  sync([]);
  expect(rows[0]!.enabled).toBe(false);
});

it("adds no schedule while the workspace is held, and still disables a removed one", () => {
  const assets = fixture("read");
  const old = {scheduleId:"old",enabled:true,intent:{constraints:["Installed agent schedule gone 1 0"]}} as unknown as Schedule;
  const created: unknown[] = [];
  const schedules = {list:()=>[old], create:(input: unknown)=>{ created.push(input); return old; }, update:(_id: string,patch: object)=>Object.assign(old,patch)};
  reconcileAgentSchedules(assets, schedules, assets, () => { throw new AdmissionBlocked(); });
  expect([created, old.enabled]).toEqual([[], false]);
  expect(() => reconcileAgentSchedules(assets, schedules, assets, () => { throw new Error("disk"); })).toThrow("disk");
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
    id: "diy", name: "DIY", version: "1.0.0", enabled: true, pinned: true,
    runtimes: ["claude-code"], effects: ["read"], toolCount: 1,
  }]);
  const disabled = assets.map(asset => ({ ...asset, enabled: false }));
  expect(installedAppCards(disabled, assets.slice(0, 1), harnesses))
    .toMatchObject([{ enabled: false, pinned: false }]);
  expect(installedAppCards(assets.slice(0, 1), assets, harnesses)).toEqual([]);
});
