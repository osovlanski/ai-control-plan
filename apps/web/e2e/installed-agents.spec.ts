import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

test("Apps shows Cockpit state and Missions shows the attached app", async ({page}, info) => {
  const title = "plan a floating shelf for the living room";
  const card = {type:"project-plan",data:{title,steps:["Measure the wall"],currency:"USD",totalCents:4800,
    materials:[{item:"Shelf kit",quantity:1,unitCents:4800}]}};
  let enabled = true;
  let registryState: "ready" | "empty" | "forbidden" = "ready";
  const fixtures: Record<string,unknown> = {
    "/api/workspace": {workspace:"test",assistants:[],repoAllowlist:[],failover:{auto:false,triggers:[]}},
    "/api/assistants": [],
    "/api/tasks/AG-test": {id:"AG-test",goal:title,state:"COMPLETED",profile:"auto",runs:[],repo_path:null,attachedApps:["DIY"]},
    "/api/tasks/AG-test/events": [{type:"message",run_id:"r",seq:1,summary:"Plan",assistant_id:"fixture",
      ts:"2026-01-01T00:00:00Z",payload:{text:JSON.stringify(card)}}],
    "/api/tasks/AG-test/sessions": [],
  };
  await page.route("**/*", route => {
    const {pathname} = new URL(route.request().url());
    if (pathname === "/api/installed-agents") {
      if (registryState === "forbidden") return route.fulfill({status:403,json:{error:"registry.read required"}});
      return route.fulfill({json:registryState === "empty" ? [] : [
        {id:"diy",name:"DIY Agent",version:"1.0.0",enabled,pinned:true,runtimes:["claude-code"],toolCount:6,effects:["read","write_local"]},
        {id:"trips",name:"Trips",version:"0.4.0",enabled:false,pinned:false,runtimes:[],toolCount:1,effects:["external_write","read","spend"]},
      ]});
    }
    if (pathname === "/api/installed-agents/diy/disable" || pathname === "/api/installed-agents/diy/enable") {
      expect(route.request().method()).toBe("POST");
      enabled = pathname.endsWith("/enable");
      return route.fulfill({json:{ok:true}});
    }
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
  await expect(page.getByRole("region",{name:"Installed apps"})).toHaveCount(0);
  await page.getByRole("link",{name:"Apps",exact:true}).click();
  const title1 = page.getByRole("main").getByRole("heading",{level:1});
  const app = page.getByRole("article",{name:"DIY Agent"});
  const toggle = app.getByRole("switch",{name:"DIY Agent"});
  await expect(title1).toHaveText("Apps. One app is on.");
  await expect(page.getByText("Specialists your missions can call on. Claude Code does the work.")).toBeVisible();
  await expect(app).toContainText("1.0.0");
  await expect(app).toContainText("Claude Code");
  await expect(app.locator(".app-numbers")).toHaveText(/tools\s*6.*pinned\s*1\.0\.0/);
  await expect(app).toContainText("On. Missions can use it.");
  await expect(app.getByRole("listitem")).toHaveText(["Reads","Writes on this computer","Not: Changes things outside","Not: Sends messages","Not: Spends money"]);
  await expect(toggle).toBeChecked();
  await toggle.click();
  await expect(app).toContainText("Off. No mission can use it.");
  await expect(toggle).not.toBeChecked();
  await expect(title1).toHaveText("Apps. All apps are off.");
  await toggle.click();
  await expect(app).toContainText("On. Missions can use it.");
  // Another tile opens its own panel, and nothing is switched by looking.
  const tiles = page.getByRole("group",{name:"Apps"});
  await expect(tiles.getByRole("button",{name:/DIY Agent/})).toContainText("Stays here");
  await tiles.getByRole("button",{name:/Trips/}).click();
  const trips = page.getByRole("article",{name:"Trips"});
  await expect(trips.getByRole("switch",{name:"Trips"})).not.toBeChecked();
  await expect(trips).toContainText("not pinned");
  await expect(trips.getByRole("listitem").last()).toHaveText("Spends money");
  await expect(app).toHaveCount(0);
  for (const width of [1440,1024,390]) {
    await page.setViewportSize({width,height:width === 390 ? 844 : 1000});
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({path:info.outputPath(`apps-${width}.png`),fullPage:true});
  }
  registryState = "empty";
  await page.reload();
  await expect(page.getByRole("region",{name:"Installed apps"})).toContainText("No apps yet.");
  registryState = "forbidden";
  await page.reload();
  await expect(page.getByRole("alert")).toContainText("Can't read the registry: missing registry.read grant");
  await page.goto("http://localhost/#/shell/AG-test");
  await expect(page.locator(".mission-conversation")).toContainText("Uses: DIY");
  const plan = page.getByRole("article",{name:"Project plan"});
  await expect(plan).toContainText("$48.00");
  await expect(plan).toContainText("Measure the wall");
  // The final answer is longer than the summary and repeats no card.
  const answer = "Plan's complete. " + "x".repeat(300) + " LAST LINE";
  const event = (seq: number, type: string, payload: Record<string,unknown>, summary = "") =>
    ({type,payload,summary,run_id:"r2",seq,assistant_id:"fixture",ts:"2026-01-01T00:00:00Z"});
  fixtures["/api/tasks/AG-test/events"] = [
    event(1,"tool.started",{tool:"mcp__installed_diy_server__diy_plan_project",toolUseId:"t",
      input:{title,steps:["Find the studs"],materials:[{item:"Bracket",quantity:1,unitCents:3500}]}}),
    event(2,"tool.completed",{toolUseId:"t"}),
    event(3,"message",{text:answer},answer.slice(0,200)),
  ];
  await page.reload();
  await expect(page.locator(".shell-messages")).toContainText("LAST LINE");
  await expect(plan).toContainText("$35.00");
  await expect(plan).toContainText("Find the studs");
  fixtures["/api/tasks/AG-test"] = {
    id:"AG-test",goal:title,state:"ROUTING",profile:"auto",runs:[],repo_path:null,matchingApps:["DIY"],
  };
  fixtures["/api/tasks/AG-test/routing"] = [{chosen:null,explanation:{ruleFired:"no-eligible-candidate",candidates:[]}}];
  await page.reload();
  await expect(page.locator(".mission-conversation")).toContainText("DIY needs a runtime with skill + MCP support. None is available now.");
});
