import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { optimizedFixture } from "../../api/test/fixtures/optimized-plan.js";
import { previewOptimizedPlan } from "../../api/src/modules/operator-optimized-plan.js";
import { explain, readPreview } from "../src/explain.js";

const preview = () => previewOptimizedPlan(optimizedFixture());
it("drives the offline bin with a planner snapshot and distinguishes conditional routes",()=>{
  const result = spawnSync(process.execPath, [fileURLToPath(new URL("../bin/aos.mjs",import.meta.url)),
    "operator","explain"], {input:JSON.stringify(preview()), encoding:"utf8"});
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("single (balanced) recommended");
  expect(result.stdout).toContain("tests (background) comparison only · gemini/");
  expect(result.stdout).toContain("alternative bedrock-direct/");
  expect(result.stdout).not.toContain("Fix parser");
});

async function run(input:string,args=["explain","--json"]) {
  const output: string[] = [];
  const code = await explain(args, (async function*(){yield Buffer.from(input);})(),
    s=>output.push(s),s=>output.push(s));
  return {code,text:output.join("")};
}
it("keeps exclusions and ledger diagnostics without account, prompt or arbitrary filter strings",async()=>{
  const args = optimizedFixture();
  args.context.ownerApprovals.clear();
  const p = previewOptimizedPlan(args);
  const c = p.decisions[0]!.comparison!;
  c.exclusions[0]!.reasons.push("private-detail");
  Object.assign(c,{sensitive:true,diagnostics:[{reason:"screening-only",batchId:"private-detail"}]});
  const result = await run(JSON.stringify(p));
  expect(result.code).toBe(0);
  expect(result.text).toContain("not approved for current scope");
  expect(result.text).not.toMatch(/private-detail|loginRevision|accountGroup|Fix parser/);
  expect(JSON.parse(result.text).phases[0]).toMatchObject({sensitive:true,selected:false,evidence:["screening-only"]});
});
it("does not turn a tie into a recommendation",()=>{
  const p = preview();
  const d = p.decisions[1]!;
  Object.assign(d,{reason:"no-clear-winner"});
  Object.assign(d.comparison!,{proposed:null});
  expect(readPreview(p).phases[1]).toMatchObject({status:"no-clear-winner",proposed:null,selected:false});
});
it("rejects oversized, invalid and terminal-control input, and never accepts execution flags",async()=>{
  expect((await run(" ".repeat(4194305))).code).toBe(1);
  expect((await run("bad input")).code).toBe(1);
  expect((await run("",["explain","--execute"])).code).toBe(2);
  const p = preview();
  p.decisions[0]!.comparison!.proposed!.target.selector = "fake\x1b[2J";
  expect(()=>readPreview(p)).toThrow();
});
