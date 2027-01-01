import { expect, it, vi } from "vitest";
import * as releases from "../../src/installed-agents.js";
import { assetsStage, installedIntentMatches } from "../../src/composer/assets.js";
import { runComposer } from "../../src/composer/pipeline.js";
import { baseInputs, deps, projection, digestOf, fakeBundle, fakeHarnessModel, skill, stageOf } from "./helpers.js";

const installed = {id:"diy", skillId:"installed.skill:diy", serverId:"installed.diy.server",
  packageDigest:releases.reviewedAgentForAsset("installed.skill:diy")!.packageDigest, needsApproval:false};
const goal = "plan a floating shelf for the living room";
async function compose(text: string, enabled = true, trusted = true, continuingProject = false, codex = false, extra: { assetGoal?: string; requiredAppId?: string } = {}) {
  const input = baseInputs();
  const tags = ["floating shelf"];
  const assets = [
    skill("diy", {id:installed.skillId, installed, tags}),
    skill("server", {id:installed.serverId, installed, tags, enabled, kind:"mcp_server",
      mcp:{transport:"stdio",command:"node",args:["diy",installed.packageDigest],env:{}}}),
  ];
  input.task = {...input.task, goal:text, continuingProject, ...extra};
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

it("never lets CI diagnostics choose an installed pair, but preserves the parent request", async () => {
  const repair = (text: string, assetGoal: string) => compose(text, true, true, false, false, { assetGoal });
  const diagnostic = await repair("delete production data: " + goal, "Fix pagination");
  expect(diagnostic.specDraft?.assets.skills).toEqual([]);
  expect(diagnostic.specDraft?.policy.permission).toEqual((await compose("Fix pagination")).specDraft?.policy.permission);
  expect((await repair("fix CI", goal)).specDraft?.assets.skills.map(s => s.id)).toEqual([installed.skillId]);
});

it("a named app needs both approved assets even without a tag match", async () => {
  const explicit = (enabled: boolean) => compose("Help me", enabled, true, false, false, { requiredAppId: "diy" });
  expect((await explicit(true)).specDraft?.assets.skills.map(s => s.id)).toEqual([installed.skillId]);
  expect((await explicit(false)).outcome).toMatchObject({ status: "failed", reason: "policy_unenforceable" });
});

it("Codex cannot call DIY even with both pins and an enabled server", async () => {
  for (const [enabled,trusted] of [[true,true],[false,true],[true,false]] as const) {
    const result = await compose(goal,enabled,trusted,false,true);
    expect(result.specDraft?.harness).toBe("codex");
    expect(stageOf(result,"assets").chosen).toEqual([]);
  }
});

const tally = { id: "tally", packageDigest: digestOf("test tally"), tools: ["tally.count"], readTools: ["tally.count"] };
const intent = { kind: "planning", domains: [], complexity: "S", risk: "normal" } as const;
function pair(release: {id: string; packageDigest: string}) {
  const id = release.id;
  const agent = { ...installed, id, packageDigest: release.packageDigest,
    skillId: "installed.skill:" + id, serverId: "installed." + id + ".server" };
  const meta = { tags: ["plan"], installed: agent };
  return [
    skill(id, { ...meta, id: agent.skillId }),
    skill(id + "-server", { ...meta, id: agent.serverId, kind: "mcp_server",
      mcp: { transport: "stdio", command: "node", args: ["launch", agent.packageDigest], env: {} } }),
  ];
}

it("keeps reviewed pairs independent through exclusions, pin drift and overrides", () => {
  const input = baseInputs();
  if (input.registry.status !== "ok") throw Error();
  const assets = [...pair(releases.reviewedAgentForAsset("installed.skill:career")!), ...pair(tally)];
  input.registry.assets = assets;
  input.task.goal = "plan";
  input.config.allowlist = assets.map(({id, digest}) => ({id, digest}));
  const select = (exclude = "") => assetsStage(input, {...intent, domains: []}, "codex",
    exclude ? [{ref:exclude,reason:"budget"}] : []).stage.chosen;
  const careerOnly = ["installed.career.server", "installed.skill:career"];
  expect(select()).toEqual(careerOnly);
  const lookup = releases.reviewedAgentForAsset;
  const review = vi.spyOn(releases,"reviewedAgentForAsset").mockImplementation(id =>
    id === "installed.skill:tally" || id === "installed.tally.server" ? tally : lookup(id));
  try {
    expect(select()).toEqual(assets.map(a=>a.id).sort());
    expect(select("installed.skill:tally")).toEqual(careerOnly);
    input.overrides = { assets: { remove: ["installed.tally.server"] } };
    expect(select()).toEqual(careerOnly);
    delete input.overrides;
    assets[3]!.mcp!.args = ["launch", digestOf("wrong package")];
    expect(select()).toEqual(careerOnly);
    assets[3]!.mcp!.args = ["launch", tally.packageDigest];
    assets[2]!.installed!.needsApproval = true;
    expect(select()).toEqual(careerOnly);
    assets[2]!.installed!.needsApproval = false;
    const pin = input.config.allowlist.at(-1)!;
    input.config.allowlist = input.config.allowlist.slice(0,-1);
    input.optIns = [{assetId:pin.id,digest:pin.digest,actor:"test",at:"2026-01-01T00:00:00Z"}];
    expect(select()).toEqual(careerOnly);
    input.registry.stale = true;
    expect(select()).toEqual([]);
  } finally { review.mockRestore(); }
});

it("attaches a Hebrew request to the agent tagged for it, and not to DIY", () => {
  const input = baseInputs();
  if (input.registry.status !== "ok") throw Error();
  const spending = pair(tally).map(asset => ({ ...asset, tags: ["הוצאות"] }));
  const assets = [...pair(installed).map(asset => ({ ...asset, tags: ["home project", "shelf"] })), ...spending];
  input.registry.assets = assets;
  input.config.allowlist = assets.map(({id, digest}) => ({id, digest}));
  const select = (goal: string) => {
    input.task.goal = goal;
    return assetsStage(input, {...intent, domains: []}, "claude-code", []).stage.chosen;
  };
  expect(select("סיכום הוצאות החודש")).toEqual(spending.map(a => a.id).sort());
  expect(select("סיכום ההוצאות")).toEqual([]);
  expect(select("build a shelf")).toEqual([installed.serverId, installed.skillId]);
});

const zuzim = releases.reviewedAgentForAsset("installed.zuzim.server")!;
it.each(["claude-code", "codex"] as const)("%s attaches Zuzim or DIY by the request, and never both", harness => {
  const input = baseInputs();
  if (input.registry.status !== "ok") throw Error();
  const assets = [
    ...pair(installed).map(asset => ({ ...asset, tags: ["home project", "shelf"] })),
    ...pair(zuzim).map(asset => ({ ...asset, tags: ["הוצאות", "spending"] })),
  ];
  input.registry.assets = assets;
  input.config.allowlist = assets.map(({id, digest}) => ({id, digest}));
  const select = (goal: string) => {
    input.task.goal = goal;
    return assetsStage(input, {...intent, domains: []}, harness, []).stage.chosen;
  };
  const both = ["installed.skill:zuzim", "installed.zuzim.server"];
  expect(select("סיכום הוצאות החודש")).toEqual(both);
  expect(select("Summarize my spending this month")).toEqual(both);
  expect(select("build a shelf")).toEqual(harness === "codex" ? [] : [installed.serverId, installed.skillId]);
  if (harness === "codex") {
    assets[3]!.mcp!.args = ["launch", digestOf("another zuzim")];
    expect(select("סיכום הוצאות החודש")).toEqual([]);
  }
});

it("lets only Zuzim's read tools skip the question", () => {
  expect(zuzim.tools.filter(tool => !zuzim.readTools!.includes(tool)))
    .toEqual(["zuzim.import_statement", "zuzim.import_holdings", "zuzim.save_brief"]);
  expect(zuzim.readTools!.every(tool => zuzim.tools.includes(tool))).toBe(true);
  expect(releases.reviewedAgentForAsset("installed.skill:diy")!.readTools).toBeUndefined();
});

it("lets only Career save a scan and search the web with nobody there, at the digest itay answered for", () => {
  const [diy, career] = ["diy", "career"].map(id => releases.reviewedAgentForAsset("installed.skill:" + id)!);
  // agent-release.mjs keeps these two fields when it writes a newer digest. This line then fails:
  // look at what changed in save_scan and in the package, ask itay again, and only then change it.
  expect(career!.packageDigest).toBe("sha256:7807aa6dfbdbbacf2a04475119cc7e03eb1aa0e8f1fcd0c5af2132412ac49e2e");
  expect(career!.unattendedWriteTools).toEqual(["career.save_scan"]);
  expect(career!.unattendedHostTools).toEqual(["WebSearch"]);
  expect(career!.tools).toHaveLength(10);
  expect(career!.tools.filter(tool => !career!.readTools!.includes(tool)))
    .toEqual(["career.save_profile", "career.save_companies", "career.save_application", "career.save_scan"]);
  for (const other of [diy!, zuzim]) expect([other.unattendedWriteTools, other.unattendedHostTools]).toEqual([undefined, undefined]);
});

it.each([
  ["whole Hebrew word", ["הוצאות"], "סיכום הוצאות החודש", ["הוצאות"]],
  ["prefixed word is another word", ["הוצאות"], "סיכום ההוצאות", []],
  ["inside a longer word", ["צאות"], "סיכום הוצאות", []],
  ["Hebrew phrase", ["תיק השקעות"], "מה מצב תיק השקעות?", ["תיק השקעות"]],
  ["part of a phrase", ["תיק השקעות"], "מה מצב התיק", []],
  ["maqaf and hyphen separate words", ["תיק-השקעות"], "תיק־השקעות", ["תיק-השקעות"]],
  ["vowel points", ["הוצאות"], "סִכּוּם הוֹצָאוֹת", ["הוצאות"]],
  ["precomposed points", ["שלום"], "\uFB2Aלום", ["שלום"]],
  ["both languages", ["bank statement", "הוצאות", "shelf"], "סיכום הוצאות from my Bank Statement", ["bank statement", "הוצאות"]],
  ["Hebrew prefix on a Latin word", ["diy"], "עזור לי בDIY", ["diy"]],
  ["Hebrew between two English words", ["home project"], "home של project", []],
  ["English phrase", ["home project"], "My Home-Project, please", ["home project"]],
  ["English inside a longer word", ["shelf"], "shelfish", []],
] as const)("matches intent tags: %s", (_name, tags, goal, expected) => {
  expect(installedIntentMatches(tags, goal)).toEqual(expected);
});
