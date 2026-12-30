import { test, expect, type Route } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** The built app's own files, and 404 for anything a test did not answer. */
function serveBuild(route: Route, pathname: string) {
  if (pathname !== "/" && !/^\/assets\/[a-zA-Z0-9_.-]+$/.test(pathname)) return route.fulfill({status:404});
  const file = pathname === "/" ? "index.html" : pathname;
  return route.fulfill({body:readFileSync(join("dist",file)),contentType:
    file.endsWith(".js") ? "text/javascript" : file.endsWith(".css") ? "text/css" :
      file.endsWith(".html") ? "text/html" : file.endsWith(".webp") ? "image/webp" : "font/woff2"});
}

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
    return serveBuild(route,pathname);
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

test("Tools shows what Cockpit installed, a jar for each kind, and changes nothing", async ({page}, info) => {
  const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
  const asset = (kind: string, name: string, over: Record<string,unknown> = {}) => ({
    id:`${kind}:${name}`,digest:`sha256:${"0".repeat(64)}`,kind,nativeKind:`claude-${kind}s`,name,description:"",tags:[],targets:["claude"],
    compatibility:{assistants:["claude"]},requirements:{secretRefs:[]},conflicts:[],lineage:{origin:"unknown"},enabled:true,installedAt:ago(900),...over});
  const both = {targets:["claude","codex"]}, off = {enabled:false};
  const assets = [
    asset("skill","review-diff",{...both,description:"Looks for bugs in a change before you see it.",lineage:{origin:"proposal",sourceUrl:"https://github.com/example/review-diff"}}),
    asset("skill","pdf-reader",{...both,description:"Reads text and tables out of PDF files."}), asset("skill","write-tests",both), asset("skill","release-notes"),
    asset("skill","sql-helper",both), asset("skill","hebrew-copy"), asset("skill","design-check"), asset("skill","plan-first",both),
    asset("skill","git-tidy",off), asset("skill","excel-maker"), asset("skill","trace-reader",off), asset("skill","api-docs",both),
    asset("skill","diy",{...both,nativeKind:"installed-agent",installedAgent:{manifest:{name:"DIY"}}}),
    asset("plugin","code-simplifier"), asset("plugin","frontend-kit"), asset("plugin","commit-tools"),
    asset("agent","reviewer"), asset("agent","researcher"), asset("agent","test-runner",off), asset("agent","doc-writer"),
    asset("hook","block-secrets",{description:"Stops a command that would print a secret."}), asset("hook","format-on-save"),
    {...asset("hook","block-secrets",{targets:["codex"]}),id:"codex-hook:block-secrets"},
    asset("mcp_server","github",{...both,requirements:{secretRefs:[{type:"env",name:"GITHUB_TOKEN"}]},mcp:{transport:"remote",url:"https://api.example.com/mcp",env:{}}}),
    asset("mcp_server","sqlite",{mcp:{transport:"stdio",command:"npx",env:{}}}), asset("mcp_server","browser",{mcp:{transport:"stdio",command:"npx",env:{}}}),
  ];
  const view: Record<string,unknown> = {enabled:true,source:"cockpit",observedAt:ago(1.5),stale:false,lastFailure:null,assets};
  let forbidden = false;
  const calls: string[] = [];
  await page.route("**/*", route => {
    const {pathname} = new URL(route.request().url());
    if (pathname.startsWith("/api/registry/") || pathname.startsWith("/api/installed-agents")) calls.push(`${route.request().method()} ${pathname}`);
    if (pathname === "/api/workspace") return route.fulfill({json:{workspace:"test",assistants:[],repoAllowlist:[],failover:{auto:false,triggers:[]}}});
    if (pathname === "/api/registry/assets") return forbidden ? route.fulfill({status:403,json:{error:"registry.read required"}}) : route.fulfill({json:view});
    if (pathname === "/api/registry/changes") return route.fulfill({json:{changes:[
      {asset_id:"skill:review-diff",change:"digest_changed",observed_at:ago(30)}, {asset_id:"mcp_server:github",change:"added",observed_at:ago(60)},
      {asset_id:"skill:gone",change:"removed",observed_at:ago(70)}, {asset_id:"skill:pdf-reader",change:"added",observed_at:ago(400)}]}});
    return serveBuild(route,pathname);
  });
  await page.goto("http://localhost/#/tools");
  const main = page.getByRole("main");
  const title = main.getByRole("heading",{level:1});
  const jars = main.getByRole("group",{name:"Kinds of tools"});
  const panel = (name: string) => main.getByRole("article",{name,exact:true});
  await expect(title).toHaveText("Tools. 23 of 26 tools are on.");
  await expect(main).toContainText("Changed last: review-diff. Read from Cockpit 90 min ago.");
  await expect(jars.getByRole("button")).toHaveText(["Skills13, 1 changed","Plugins3","Agents4","Hooks3","MCP servers3, 1 changed","RulesNone"]);
  // What changed lately is first and open; what is off is last.
  const skills = main.getByRole("group",{name:"Skills",exact:true}).getByRole("button");
  await expect(skills.first()).toHaveText("review-diff, changed");
  await expect(skills.last()).toHaveText("trace-reader, off");
  await expect(panel("review-diff")).toContainText("Looks for bugs in a change before you see it.");
  await expect(panel("review-diff").locator("dl")).toHaveText("Used byClaude Code, CodexFromA proposal you accepted, github.comChanged30 h ago");
  for (const width of [1440,1024,390]) {
    await page.setViewportSize({width,height:width === 390 ? 844 : 1000});
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({path:info.outputPath(`tools-${width}.png`),fullPage:true});
  }
  await main.getByRole("searchbox",{name:"Find in Skills"}).fill("pdf");
  await expect(skills).toHaveText(["pdf-reader"]);
  await main.getByRole("searchbox").fill("nothing like it");
  await expect(main).toContainText("No tool fits that.");
  await main.getByRole("searchbox").fill("diy");
  await skills.click();
  await expect(panel("diy")).toContainText("Part of the DIY app.");
  // Two hooks share a name, so each says whose it is.
  await jars.getByRole("button",{name:/Hooks/}).click();
  await main.getByRole("button",{name:"block-secrets (Codex)"}).click();
  await expect(panel("block-secrets (Codex)")).toContainText("Runs code on your server");
  await jars.getByRole("button",{name:/MCP servers/}).click();
  await expect(panel("github").locator("dl")).toHaveText("Used byClaude Code, CodexReachConnects to api.example.comNeedsGITHUB_TOKEN. Kept on the serverAdded3 days ago");
  await page.screenshot({path:info.outputPath("tools-390-mcp.png"),fullPage:true});
  await jars.getByRole("button",{name:/Rules/}).click();
  await expect(main).toContainText("Cockpit has no rules.");
  // A failed read keeps the last list and says why.
  Object.assign(view,{lastFailure:"unreachable"});
  await page.reload();
  await expect(main.getByRole("status")).toHaveText("Cockpit did not answer.");
  await expect(title).toHaveText("Tools. 23 of 26 tools are on.");
  Object.assign(view,{enabled:false,observedAt:null,lastFailure:null,assets:[]});
  await page.reload();
  await expect(title).toHaveText("Tools. Cockpit is not connected.");
  await page.screenshot({path:info.outputPath("tools-390-off.png"),fullPage:true});
  forbidden = true;
  await page.reload();
  await expect(main.getByRole("alert")).toContainText("Can't read the registry: missing registry.read grant");
  expect(calls.every(c => c.startsWith("GET /api/registry/"))).toBe(true);
  // Tools is a tab of Apps, and the rail says so.
  await expect(page.getByRole("navigation",{name:"System"}).getByRole("link",{name:"Apps",exact:true})).toHaveAttribute("aria-current","page");
  await main.getByRole("navigation",{name:"Apps pages"}).getByRole("link",{name:"Apps"}).click();
  await expect(main.getByRole("region",{name:"Installed apps"})).toBeVisible();
});
