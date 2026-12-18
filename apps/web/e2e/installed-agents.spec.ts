import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

test("Agents shows the registry and Missions renders a plan without composer changes", async ({page}) => {
  const title = "plan a floating shelf for the living room";
  const card = {type:"project-plan",data:{title,steps:["Measure the wall"],currency:"USD",totalCents:4800,
    materials:[{item:"Shelf kit",quantity:1,unitCents:4800}]}};
  const fixtures: Record<string,unknown> = {
    "/api/workspace": {workspace:"test",assistants:[],repoAllowlist:[],failover:{auto:false,triggers:[]}},
    "/api/assistants": [],
    "/api/registry/assets": {assets:[{kind:"skill",enabled:true,installedAgent:{manifest:{id:"diy",name:"DIY Agent",version:"1.0.0"}}}]},
    "/api/tasks/AG-test": {id:"AG-test",goal:title,state:"COMPLETED",profile:"auto",runs:[],repo_path:null},
    "/api/tasks/AG-test/events": [{type:"message",run_id:"r",seq:1,summary:"Plan",assistant_id:"fixture",
      ts:"2026-01-01T00:00:00Z",payload:{text:JSON.stringify(card)}}],
    "/api/tasks/AG-test/sessions": [],
  };
  await page.route("**/*", route => {
    const {pathname} = new URL(route.request().url());
    if (Object.hasOwn(fixtures,pathname)) return route.fulfill({json:fixtures[pathname]});
    if (pathname === "/" || /^\/assets\/[a-zA-Z0-9_.-]+$/.test(pathname)) {
      const file = pathname === "/" ? "index.html" : pathname;
      return route.fulfill({body:readFileSync(join("dist",file)),contentType:
        file.endsWith(".js") ? "text/javascript" : file.endsWith(".css") ? "text/css" :
          file.endsWith(".html") ? "text/html" : "font/woff2"});
    }
    return route.fulfill({status:404});
  });
  await page.goto("http://localhost/#/agents");
  await expect(page.getByRole("region",{name:"Installed agents"})).toContainText("DIY Agent · v1.0.0 · Enabled");
  await page.goto("http://localhost/#/shell/AG-test");
  const plan = page.getByRole("article",{name:"Project plan"});
  await expect(plan).toContainText("$48.00");
  await expect(plan).toContainText("Measure the wall");
});
