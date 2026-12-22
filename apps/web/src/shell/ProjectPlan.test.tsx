import { expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ProjectPlan, projectPlan } from "./ProjectPlan.js";

it("renders a bounded plain-text card, never markup or inconsistent totals", () => {
  const data = { title:"<shelf>", currency:"USD", totalCents:4800, steps:["Measure"],
    materials:[{item:"Board",quantity:2,unitCents:2400}] };
  const text = "```project-plan\n" + JSON.stringify({type:"project-plan",data}) + "\n```";
  const html = renderToStaticMarkup(<ProjectPlan events={[{type:"message",payload:{text},summary:"",
    ts:"",phase:null,seq:1,run_id:"r",assistant_id:"a"}]} />);
  expect(html).toContain("&lt;shelf&gt;");
  expect(html).toContain("$48.00");
  expect(projectPlan(text.replace("4800","5000"))).toBeUndefined();
  expect(projectPlan("ordinary response")).toBeUndefined();
});

it("builds the card from the latest run's completed plan_project call when no message repeats it", () => {
  const event = (seq: number, run_id: string, type: string, payload: Record<string, unknown>) =>
    ({type, payload, summary:"", ts:"", phase:null, seq, run_id, assistant_id:"a"});
  const input = { title:"Shelf", steps:["Measure"], materials:[{item:"Board",quantity:2,unitCents:2400}] };
  const old = "```project-plan\n" + JSON.stringify({type:"project-plan",
    data:{...input, title:"Old shelf", currency:"USD", totalCents:4800}}) + "\n```";
  const call = [
    event(1,"r1","message",{text:old}),
    event(2,"r2","tool.started",{tool:"mcp__installed_diy_server__diy_plan_project",toolUseId:"t",input}),
    event(3,"r2","message",{text:"Plan's complete."}),
  ];
  expect(renderToStaticMarkup(<ProjectPlan events={call} />)).toBe("");
  const html = renderToStaticMarkup(<ProjectPlan events={[...call, event(4,"r2","tool.completed",{toolUseId:"t"})]} />);
  expect(html).toContain("$48.00");
  expect(html).not.toContain("Old shelf");
});
