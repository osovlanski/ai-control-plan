import { expect, it } from "vitest";
import { runComposer } from "../../src/composer/pipeline.js";
import { baseInputs, deps, projection, digestOf, fakeBundle, fakeHarnessModel, skill, stageOf } from "./helpers.js";

const installed = {id:"diy", skillId:"installed.skill:diy", serverId:"installed.diy.server",
  packageDigest:digestOf("package"), needsApproval:false};
const goal = "plan a floating shelf for the living room";
async function compose(text: string, enabled = true, trusted = true, continuingProject = false, codex = false) {
  const input = baseInputs();
  const tags = ["floating shelf"];
  const assets = [
    skill("diy", {id:installed.skillId, installed, tags}),
    skill("server", {id:installed.serverId, installed, tags, enabled, kind:"mcp_server",
      mcp:{transport:"stdio",command:"node",args:["diy"],env:{}}}),
  ];
  input.task = {...input.task, goal:text, continuingProject};
  if (input.registry.status !== "ok") throw Error();
  input.registry.assets = assets;
  input.config.allowlist = trusted ? assets.map(({id,digest}) => ({id,digest})) : [];
  return runComposer(input, {harnessModel:fakeHarnessModel(codex ? projection({
    candidates:[{assistantId:"personal-codex",modelId:"fixture"}],filters:[],
    chosen:{...projection().chosen!, assistantId:"personal-codex", harness:"codex",modelId:"fixture"},
  }) : undefined),bundle:fakeBundle()},deps);
}

it("records the pair in the spec and decision for plan and contextual save", async () => {
  for (const result of [await compose(goal),await compose("save it",true,true,true)]) {
    expect(result.specDraft?.assets.skills.map(s=>s.id)).toEqual([installed.skillId]);
    expect(result.specDraft?.assets.mcp_servers.map(s=>s.id)).toEqual([installed.serverId]);
    expect(stageOf(result,"assets").chosen).toEqual([installed.serverId,installed.skillId]);
    expect(result.compositionDigest).toBeTruthy();
  }
});
it("does not attach either asset on a miss, disable or trust failure", async () => {
  for (const result of [await compose("save it"),await compose("floating shelfish"),await compose(goal,false),await compose(goal,true,false)]) {
    expect(result.specDraft?.assets.skills).toEqual([]);
    expect(result.specDraft?.assets.mcp_servers).toEqual([]);
  }
});

it("Codex DIY golden pair requires both pins and an enabled server", async () => {
  for (const [enabled,trusted] of [[true,true],[false,true],[true,false]] as const) {
    const result = await compose(goal,enabled,trusted,false,true);
    expect(result.specDraft?.harness).toBe("codex");
    expect(stageOf(result,"assets").chosen).toEqual(enabled && trusted ? [installed.serverId,installed.skillId] : []);
  }
});
