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
