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
  await expect(app.locator(".app-numbers")).toHaveText(/tools\s*6.*approved\s*1\.0\.0/);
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
  await expect(trips).toContainText("not approved");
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

test("Apps installs an app and approves a version, each only after a second press", async ({page}, info) => {
  const digest = (c: string) => `sha256:${c.repeat(64)}`;
  const zuzim = {id:"zuzim",name:"Zuzim",version:"0.2.0",enabled:true,pinned:false,runtimes:["claude-code"],toolCount:9,effects:["read","write_local"],packageDigest:digest("b")};
  const career = {id:"career",name:"Career",version:"0.1.0",toolCount:7,effects:["read","write_local"],packageDigest:digest("c")};
  let installed = [zuzim], offers: object[] = [{...career,secrets:[{type:"env",name:"SEARCH_KEY"}],schedules:1,update:false}];
  let answer = 200;
  const posts: Array<[string, unknown]> = [];
  await page.route("**/*", route => {
    const {pathname} = new URL(route.request().url());
    if (pathname === "/api/workspace") return route.fulfill({json:{workspace:"test",assistants:[],repoAllowlist:[],failover:{auto:false,triggers:[]}}});
    if (pathname === "/api/installed-agents") return route.fulfill({json:installed});
    if (pathname === "/api/installed-agents/available") return route.fulfill({json:offers});
    if (route.request().method() === "POST" && pathname.startsWith("/api/installed-agents/")) {
      posts.push([pathname,route.request().postDataJSON()]);
      if (answer !== 200) return route.fulfill({status:answer,json:{error:"The app changed since you read it. Nothing was approved."}});
      if (pathname.endsWith("/install")) { installed = [...installed,{...career,enabled:true,pinned:true,runtimes:["claude-code"]}]; offers = []; }
      else installed = installed.map(a => a.id === "zuzim" ? {...a,pinned:true} : a);
      return route.fulfill({json:{ok:true}});
    }
    return serveBuild(route,pathname);
  });
  await page.goto("http://localhost/#/apps");
  const tiles = page.getByRole("group",{name:"Apps",exact:true});
  const panel = (name: string) => page.getByRole("article",{name});
  // Zuzim is installed and on, and nobody approved this version yet.
  await expect(panel("Zuzim")).toContainText("this version is not approved for missions");
  await panel("Zuzim").getByRole("button",{name:"Approve"}).click();
  const ask = panel("Zuzim").getByRole("group",{name:"Approve Zuzim 0.2.0?"});
  await expect(ask).toContainText("Only this version. The next one asks again.");
  await expect(ask.getByRole("button",{name:"Not now"})).toBeFocused();
  await ask.getByRole("button",{name:"Not now"}).click();
  await expect(ask).toHaveCount(0);
  expect(posts).toEqual([]);
  // Career is only on offer. The first press says what comes with it.
  await expect(tiles.getByRole("button",{name:/Career/})).toContainText("Not installed");
  await tiles.getByRole("button",{name:/Career/}).click();
  await expect(panel("Career").getByRole("switch")).toHaveCount(0);
  await panel("Career").getByRole("button",{name:"Install"}).click();
  await expect(panel("Career").getByRole("listitem").filter({hasText:/SEARCH_KEY|schedule/})).toHaveText([
    "It needs SEARCH_KEY, set on the server.","It adds a schedule, paused until you turn it on."]);
  for (const width of [1440,390]) {
    await page.setViewportSize({width,height:width === 390 ? 844 : 1000});
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({path:info.outputPath(`apps-install-${width}.png`),fullPage:true});
  }
  // A version that changed meanwhile is refused, and the page says so and keeps the offer.
  answer = 409;
  await panel("Career").getByRole("group").getByRole("button",{name:"Install"}).click();
  await expect(page.getByRole("alert")).toHaveText("Can't update Career: The app changed since you read it. Nothing was approved.");
  answer = 200;
  await panel("Career").getByRole("button",{name:"Install"}).click();
  await panel("Career").getByRole("group").getByRole("button",{name:"Install"}).click();
  await expect(panel("Career")).toContainText("On. Missions can use it.");
  await expect(panel("Career").getByRole("switch",{name:"Career"})).toBeChecked();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await tiles.getByRole("button",{name:/Zuzim/}).click();
  await panel("Zuzim").getByRole("button",{name:"Approve"}).click();
  await ask.getByRole("button",{name:"Approve"}).click();
  await expect(panel("Zuzim")).toContainText("On. Missions can use it.");
  expect(posts).toEqual([["/api/installed-agents/career/install",{packageDigest:digest("c")}],["/api/installed-agents/career/install",{packageDigest:digest("c")}],
    ["/api/installed-agents/zuzim/approve",{packageDigest:digest("b")}]]);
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

test("a tool goes off, is removed and is put back, each after a press that says what it does", async ({page}, info) => {
  const at = new Date(Date.now() - 3_600_000).toISOString();
  const digest = `sha256:${"0".repeat(64)}`;
  const asset = (id: string, kind: string, targets: string[], over: Record<string,unknown> = {}) => ({
    id,digest,kind,nativeKind:id.split(":")[0],name:id.split(":")[1],description:"",tags:[],targets,compatibility:{assistants:["claude"]},
    requirements:{secretRefs:[]},conflicts:[],lineage:{origin:"unknown"},enabled:true,installedAt:at,...over});
  let assets = [asset("claude-skills:tdd","skill",["claude","cursor","codex"]),asset("claude-skills:ship","skill",["claude"]),
    asset("claude-hooks:guard","hook",["claude"]),asset("claude-plugins:kit","plugin",["claude"])];
  let trash: object[] = [], answer = 200, ready = true;
  const posts: unknown[] = [];
  const powers = () => ({trash,tools:assets.filter(a => a.kind !== "plugin").map(a => ({id:a.id,actions:[a.enabled ? "disable" : "enable","remove"],keepsOn:a.targets.includes("codex") ? ["codex"] : []}))});
  await page.route("**/*", route => {
    const {pathname} = new URL(route.request().url());
    if (pathname === "/api/workspace") return route.fulfill({json:{workspace:"test",assistants:[],repoAllowlist:[],failover:{auto:false,triggers:[]}}});
    if (pathname === "/api/registry/assets") return route.fulfill({json:{enabled:true,source:"cockpit",observedAt:at,stale:false,lastFailure:null,assets}});
    if (pathname === "/api/registry/changes") return route.fulfill({json:{changes:[]}});
    if (pathname === "/api/cockpit/tools") return ready ? route.fulfill({json:powers()}) : route.fulfill({status:503,json:{error:"Changing tools is not set up on this server"}});
    if (route.request().method() === "POST") {
      posts.push([decodeURIComponent(pathname),route.request().postDataJSON()]);
      if (answer !== 200) return route.fulfill({status:answer,json:{error:"It changed since you read it. Nothing was done."}});
      if (pathname.endsWith("/disable")) assets = assets.map(a => a.name === "tdd" ? {...a,enabled:false} : a);
      if (pathname.endsWith("/remove")) { assets = assets.filter(a => a.name !== "guard"); trash = [{id:"claude-hooks:guard-1767000000000",name:"guard",kind:"hook",removedAt:at,assistants:["claude"]}]; }
      if (pathname.endsWith("/restore")) { trash = []; assets = [...assets,asset("claude-hooks:guard","hook",["claude"])]; }
      return route.fulfill({json:{ok:true}});
    }
    return serveBuild(route,pathname);
  });
  await page.goto("http://localhost/#/tools");
  const main = page.getByRole("main");
  const panel = (name: string) => main.getByRole("article",{name,exact:true});
  const ask = main.getByRole("group",{name:/\?$/});
  await main.getByRole("button",{name:"tdd",exact:true}).click();
  await panel("tdd").getByRole("button",{name:"Turn off"}).click();
  await expect(ask).toContainText("Turn off tdd?");
  await expect(ask.getByRole("listitem")).toHaveText(["Claude Code, Cursor will not use it from the next session.","Codex keeps its own copy on."]);
  await expect(ask.getByRole("button",{name:"Not now"})).toBeFocused();
  expect(posts).toEqual([]);
  // A tool that changed meanwhile stays as it is, and the page says so.
  answer = 409;
  await ask.getByRole("button",{name:"Turn off"}).click();
  await expect(main.getByRole("alert")).toHaveText("Can’t turn off tdd: It changed since you read it. Nothing was done.");
  answer = 200;
  await panel("tdd").getByRole("button",{name:"Turn off"}).click();
  await ask.getByRole("button",{name:"Turn off"}).click();
  await expect(main.getByRole("status")).toHaveText("tdd is off.");
  await expect(main.getByRole("alert")).toHaveCount(0);
  await expect(panel("tdd").getByRole("button")).toHaveText(["Turn on","Remove"]);

  await main.getByRole("button",{name:/^Plugins/}).click();
  await expect(panel("kit")).toContainText("It can’t be changed from here.");
  await expect(panel("kit").getByRole("button")).toHaveCount(0);
  await main.getByRole("button",{name:/^Hooks/}).click();
  await panel("guard").getByRole("button",{name:"Remove"}).click();
  await expect(ask).toContainText("A hook can be a safety check.");
  for (const width of [1440,390]) {
    await page.setViewportSize({width,height:width === 390 ? 844 : 1000});
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({path:info.outputPath(`tools-remove-${width}.png`),fullPage:true});
  }
  await ask.getByRole("button",{name:"Remove"}).click();
  await expect(main.getByRole("status")).toHaveText("guard is in the trash.");
  await expect(main.locator(".tool-trash summary")).toHaveText("In the trash: 1");
  await expect(main.locator(".tool-trash li")).toContainText("Hook, 60 min ago");
  await page.screenshot({path:info.outputPath("tools-trash-390.png"),fullPage:true});
  await main.getByRole("button",{name:"Put guard back"}).click();
  await expect(main.getByRole("status")).toHaveText("guard is back.");
  await expect(main.locator(".tool-trash")).toHaveCount(0);
  expect(posts).toEqual([["/api/cockpit/tools/claude-skills:tdd/disable",{digest}],["/api/cockpit/tools/claude-skills:tdd/disable",{digest}],
    ["/api/cockpit/tools/claude-hooks:guard/remove",{digest}],["/api/cockpit/trash/claude-hooks:guard-1767000000000/restore",null]]);
  // Until the server is set up for it, the page only looks.
  ready = false;
  await page.reload();
  await expect(main).toContainText("Changes are made in Cockpit.");
  await expect(main.getByRole("button",{name:"Turn off"})).toHaveCount(0);
});

test("Health shows the parts around Cockpit, says what stopped, and starts nothing", async ({page}, info) => {
  const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
  const job = (name: string, over: Record<string,unknown> = {}) => ({name,installed:true,failed:false,lastRunAt:ago(5),...over});
  const view = {enabled:true,source:"cockpit",observedAt:ago(1.5),stale:false,lastFailure:null,assets:[]};
  const health = {checkedAt:ago(0),jobs:[job("ai-trends-scan",{failed:true}),job("proposals-archive"),job("context-check"),job("ai-sync",{installed:false})],
    search:{logErrors:true,emptyInARow:1,waiting:4},sources:[{id:"github",state:"ok"},{id:"youtube",state:"off"},{id:"reddit",state:"limited"}],
    memory:{findings:{stale:3,ghost:2,orphan:0}},usage:{on:false,waiting:0,lastSentAt:null,stopped:false}};
  let answers = true;
  const calls: string[] = [];
  await page.route("**/*", route => {
    const {pathname} = new URL(route.request().url());
    if (/^\/api\/(registry|cockpit|installed-agents)/.test(pathname)) calls.push(`${route.request().method()} ${pathname}`);
    if (pathname === "/api/workspace") return route.fulfill({json:{workspace:"test",assistants:[],repoAllowlist:[],failover:{auto:false,triggers:[]}}});
    if (pathname === "/api/registry/assets") return route.fulfill({json:view});
    if (pathname === "/api/cockpit/health") return answers ? route.fulfill({json:health}) : route.fulfill({status:502,json:{error:"Cockpit did not answer"}});
    return serveBuild(route,pathname);
  });
  await page.goto("http://localhost/#/health");
  const main = page.getByRole("main");
  const title = main.getByRole("heading",{level:1});
  const ring = main.getByRole("group",{name:"Parts around Cockpit"});
  const panel = (name: string) => main.getByRole("article",{name,exact:true});
  await expect(title).toHaveText("Health. One part stopped.");
  // What stopped is open first, and its state is in words too.
  await expect(panel("Tool search")).toContainText("Failed, 5 h ago. 4 finds wait for you in Cockpit.");
  await expect(ring.getByRole("button")).toHaveText(["Tool list, working","Memory, working","Usage, off","Tool search, stopped","Sources, needs a look","Daily jobs, working"]);
  for (const width of [1440,1024,390]) {
    await page.setViewportSize({width,height:width === 390 ? 844 : 1000});
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    // No part covers another, or leaves the picture.
    const boxes = await ring.getByRole("button").evaluateAll(all => all.map(b => { const {left,right,top,bottom} = b.getBoundingClientRect(); return {left,right,top,bottom}; }));
    const outer = (await main.boundingBox())!;
    for (const [i,a] of boxes.entries()) {
      expect(a.left >= outer.x && a.right <= outer.x + outer.width).toBe(true);
      for (const b of boxes.slice(i + 1)) expect(a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top).toBe(true);
    }
    await page.screenshot({path:info.outputPath(`health-${width}.png`),fullPage:true});
  }
  await ring.getByRole("button",{name:/^Sources/}).click();
  await expect(panel("Sources").getByRole("listitem")).toHaveText(["GitHubIts key is in place","YouTubeOff, it has no key","RedditNo key, so it may refuse"]);
  await ring.getByRole("button",{name:/^Daily jobs/}).click();
  await expect(panel("Daily jobs")).toContainText("2 of 3 jobs run by themselves.");
  answers = false;
  await page.reload();
  await expect(title).toHaveText("Health. Cockpit does not answer.");
  await expect(main.getByRole("alert")).toHaveCount(0);
  // The plane's own copy still counts, and the rest is not known.
  await expect(ring.getByRole("button")).toHaveText(["Tool list, working",...["Memory","Usage","Tool search","Sources","Daily jobs"].map(name => `${name}, not known`)]);
  expect([...new Set(calls)].sort()).toEqual(["GET /api/cockpit/health","GET /api/registry/assets"]);
  await expect(page.getByRole("navigation",{name:"System"}).getByRole("link",{name:"Settings",exact:true})).toHaveAttribute("aria-current","page");
});

test("Memory shows what waits and every note on a map, and changes nothing", async ({page}, info) => {
  const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
  const words = ["Build","Type check","Deploy steps","Login test","Database copy","Test data","Release day","Backups","Who approves","API version","Colours","Phone menu","Home page","Limits","Models","Prices"];
  const place = (i: number, of: number, r: number) => ({x:.5 + Math.cos(i / of * 6.283) * r,y:.5 + Math.sin(i / of * 6.283) * r});
  const note = (name: string, over: Record<string,unknown> = {}) => ({name,about:`What the agents learned about ${name.toLowerCase()}.`,project:"ai-control-plan",kind:"note",changedAt:ago(50),tidy:[],...over});
  const notes = [note("ai-control-plan",{kind:"index",about:"",x:.5,y:.5}),
    ...words.map((w,i) => note(w,{...place(i,words.length,i % 2 ? .5 : .32),tidy:i === 2 ? ["stale","orphan"] : i === 6 ? ["stale"] : []})),
    note("Rollback",{kind:"missing",about:"",project:null,changedAt:null,x:.95,y:.05,tidy:["ghost"]})];
  const waits = (id: string, name: string, over: Record<string,unknown> = {}) => ({id,kind:"gotcha",name,about:"The login test needs a fresh database.",text:"A shared one makes it fail about once in ten runs.",taskId:"AG-1",into:"ai-control-plan",replaces:[],checksPassed:true,at:ago(2),...over});
  const memory: Record<string,unknown> = {checkedAt:ago(0),notes,links:[...words.map((_,i) => [0,i + 1]).filter(([,b]) => b !== 3),[1,17]],more:0,checked:true,
    inbox:{on:true,waiting:[waits("p1","fresh-database"),waits("p2","type-check-alone",{kind:"decision",replaces:["Type check"],checksPassed:null,into:null})]}};
  let status = 200;
  const calls: string[] = [];
  await page.route("**/*", route => {
    const {pathname} = new URL(route.request().url());
    if (pathname.startsWith("/api/cockpit") || pathname.startsWith("/api/memory")) calls.push(`${route.request().method()} ${pathname}`);
    if (pathname === "/api/workspace") return route.fulfill({json:{workspace:"test",assistants:[],repoAllowlist:[],failover:{auto:false,triggers:[]}}});
    if (pathname === "/api/cockpit/memory") return status === 200 ? route.fulfill({json:memory}) : route.fulfill({status,json:{error:status === 403 ? "memory.read required" : "off"}});
    return serveBuild(route,pathname);
  });
  await page.goto("http://localhost/#/memory");
  const main = page.getByRole("main");
  const title = main.getByRole("heading",{level:1});
  const panel = (name: string) => main.getByRole("article",{name,exact:true});
  const names = main.getByRole("group",{name:"Notes",exact:true}).getByRole("button");
  await expect(title).toHaveText("Memory. Two notes wait for you.");
  await expect(main).toContainText("Your agents keep 16 notes. Read from Cockpit just now.");
  await expect(panel("Inbox")).toContainText("1 of 2, from a mission");
  await expect(panel("Inbox")).toContainText("A shared one makes it fail about once in ten runs.");
  await expect(panel("Inbox").getByRole("link",{name:"Open the mission"})).toHaveAttribute("href","#/missions/AG-1");
  await expect(names).toHaveCount(18);
  for (const width of [1440,1024,390]) {
    await page.setViewportSize({width,height:width === 390 ? 844 : 1000});
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({path:info.outputPath(`memory-${width}.png`),fullPage:true});
  }
  await panel("Inbox").getByRole("button",{name:"Next"}).click();
  await expect(panel("Inbox").locator("dl")).toHaveText("KindDecisionGoes intoA group you pickReplacesType checkChecksNone ran");
  await main.getByRole("group",{name:"Notes to tidy"}).getByRole("button",{name:"Old 2"}).click();
  await expect(names).toHaveText(["Deploy steps","Release day"]);
  await names.first().click();
  await expect(panel("Deploy steps")).toContainText("No note links to it");
  await expect(panel("Deploy steps").locator("dl")).toHaveText("Kept inai-control-planLinked toNo other noteChanged2 days ago");
  await main.getByRole("group",{name:"Notes to tidy"}).getByRole("button",{name:"Old 2"}).click();
  await main.getByRole("searchbox",{name:"Find a note"}).fill("roll");
  await names.click();
  await expect(panel("Rollback")).toContainText("Nobody wrote it yet");
  await panel("Rollback").getByRole("button",{name:"Back to the inbox"}).click();
  await expect(panel("Inbox")).toBeVisible();
  // A bead on the map opens its note too.
  await main.locator(".memory-map button[title='Backups']").click();
  await expect(panel("Backups")).toBeVisible();
  expect([...new Set(calls)]).toEqual(["GET /api/cockpit/memory"]);
  for (const [code,words] of [[403,"Memory. The notes can’t be read."],[502,"Memory. Cockpit does not answer."],[503,"Memory. The link to Cockpit is off."]] as const) {
    status = code;
    await page.reload();
    await expect(title).toHaveText(words);
    if (code === 403) await expect(main.getByRole("alert")).toContainText("Add memory.read to its grants");
  }
});

test("Usage sets missions beside the sessions outside, day by day, and starts nothing", async ({page}, info) => {
  const counts = [[1,0],[2,1],[0,0],[3,2],[4,1],[2,0],[1,3],[0,1],[5,2],[3,1],[2,0],[4,2],[6,1],[2,1]] as const;
  const days = counts.map(([missions,outside],i) => ({date:new Date(Date.UTC(2026,11,17 + i)).toISOString().slice(0,10),missions,outside}));
  const usage: Record<string,unknown> = {checkedAt:new Date().toISOString(),days,missions:31,outside:15,atLeast:false,
    tools:[["review","plugin",31],["plan-first","skill",22],["ship","skill",14],["debug","skill",9],["write-tests","skill",6],["a-very-long-skill-name-that-someone-gave-to-a-small-skill","skill",2]].map(([name,kind,uses]) => ({name,kind,uses})),
    findings:[{kind:"repeats",n:11,name:"shop"},{kind:"denied",n:6},{kind:"unused-tools",n:8},{kind:"one-model",n:88,name:"claude-opus-4"}]};
  let status = 200;
  const calls: string[] = [];
  await page.route("**/*", route => {
    const {pathname} = new URL(route.request().url());
    if (pathname.startsWith("/api/cockpit")) calls.push(`${route.request().method()} ${pathname}`);
    if (pathname === "/api/workspace") return route.fulfill({json:{workspace:"test",assistants:[],repoAllowlist:[],failover:{auto:false,triggers:[]}}});
    if (pathname === "/api/cockpit/usage") return status === 200 ? route.fulfill({json:usage}) : route.fulfill({status,json:{error:status === 403 ? "telemetry.read required" : "off"}});
    return serveBuild(route,pathname);
  });
  await page.goto("http://localhost/#/usage");
  const main = page.getByRole("main");
  const title = main.getByRole("heading",{level:1});
  const chart = main.getByRole("region",{name:"Day by day"});
  const bars = chart.getByRole("group",{name:"Days"}).getByRole("button");
  await expect(title).toHaveText("Usage. 31 missions, and 15 sessions outside.");
  await expect(main).toContainText("The last 14 days. Read from Cockpit just now.");
  await expect(bars).toHaveCount(14);
  await expect(chart).toContainText("Today 2 missions, 1 session outside.");
  for (const width of [1440,1024,390]) {
    await page.setViewportSize({width,height:width === 390 ? 844 : 1000});
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    // The fullest day is higher than the first, and no column leaves the chart.
    const box = async (i: number) => (await bars.nth(i).locator("i").first().boundingBox())!;
    const [first,fullest,plot] = [await box(0),await box(12),(await bars.nth(12).boundingBox())!];
    expect(fullest.y).toBeLessThan(first.y);
    expect(fullest.y).toBeGreaterThanOrEqual(plot.y - 3);
    await page.screenshot({path:info.outputPath(`usage-${width}.png`),fullPage:true});
  }
  await bars.nth(3).click();
  await expect(chart).toContainText("Sunday 20 Dec 3 missions, 2 sessions outside.");
  await page.keyboard.press("ArrowLeft");
  await expect(bars.nth(2)).toBeFocused();
  await expect(chart).toContainText("Saturday 19 Dec Nothing ran.");
  await expect(main.getByRole("region",{name:"Used most"}).getByRole("listitem").first()).toHaveText("review31 uses");
  const slow = main.getByRole("region",{name:"What slowed you down"}).getByRole("article");
  await expect(slow.getByRole("heading")).toHaveText(["A session in shop kept failing","6 steps were refused","8 skills never used","claude-opus-4 did 88% of the work"]);
  await expect(slow.getByRole("link",{name:"Open Tools"})).toHaveAttribute("href","#/tools");
  await expect(main.getByRole("article").getByRole("button")).toHaveCount(0);
  Object.assign(usage,{outside:null,days:days.map(d => ({...d,outside:null})),tools:null,findings:[]});
  await page.reload();
  await expect(title).toHaveText("Usage. 31 missions ran.");
  await expect(main).toContainText("Cockpit did not give its sessions, so only missions are here.");
  await expect(main).toContainText("Cockpit did not say which skills ran.");
  expect([...new Set(calls)]).toEqual(["GET /api/cockpit/usage"]);
  for (const [code,words] of [[403,"Usage. The numbers can’t be read."],[502,"Usage. Cockpit does not answer."],[503,"Usage. The link to Cockpit is off."]] as const) {
    status = code;
    await page.reload();
    await expect(title).toHaveText(words);
    if (code === 403) await expect(main.getByRole("alert")).toContainText("Add telemetry.read to its grants");
  }
  await expect(page.getByRole("navigation",{name:"System"}).getByRole("link",{name:"Settings",exact:true})).toHaveAttribute("aria-current","page");
});

test("Discover shows what the search found, the best fit first, and installs nothing", async ({page}, info) => {
  const day = (back: number) => { const d = new Date(Date.now() - back * 86_400_000); return [d.getFullYear(),d.getMonth() + 1,d.getDate()].map(n => String(n).padStart(2,"0")).join("-"); };
  const find = (name: string, kind: string, score: number | null, back: number, over: Record<string,unknown> = {}) => ({id:`${day(back)}:claude-${kind}s:${name}`,name,kind,assistant:"claude",score,stars:1115,foundOn:day(back),url:`https://github.com/someone/${name}`,...over});
  const finds = {checkedAt:new Date().toISOString(),more:0,finds:[find("changelog","skill",14,1),find("agent-browser","plugin",13,1),find("safety-net","hook",12,2,{stars:85_400}),find("mcp-builder","plugin",12,3),
    find("tidy-rules","rule",11,3,{assistant:"cursor"}),find("planning-with-files","skill",10,4),find("a-very-long-name-that-someone-gave-to-a-small-agent","agent",9,5),find("session-report","plugin",9,5),find("web-performance","skill",8,6),find("no-score","skill",null,6,{url:null,stars:null})]};
  const words: Record<string,unknown> = {what:"Writes a changelog from the commits since the last release.",why:"You write one by hand for each release, and the commits already say what changed.",watch:"It reads the whole history of the project. Check that nothing private is in it."};
  let status = 200;
  const calls: string[] = [];
  await page.route("**/*", route => {
    const {pathname} = new URL(route.request().url());
    if (pathname.startsWith("/api/cockpit")) calls.push(`${route.request().method()} ${decodeURIComponent(pathname)}`);
    if (pathname === "/api/workspace") return route.fulfill({json:{workspace:"test",assistants:[],repoAllowlist:[],failover:{auto:false,triggers:[]}}});
    if (pathname === "/api/cockpit/finds") return status === 200 ? route.fulfill({json:finds}) : route.fulfill({status,json:{error:"off"}});
    if (pathname.startsWith("/api/cockpit/finds/")) return pathname.includes("no-score") ? route.fulfill({status:502,json:{error:"Cockpit did not answer"}}) : route.fulfill({json:words});
    return serveBuild(route,pathname);
  });
  await page.goto("http://localhost/#/discover");
  const main = page.getByRole("main");
  const title = main.getByRole("heading",{level:1});
  const drops = main.getByRole("group",{name:"Finds"}).getByRole("button");
  const panel = (name: string) => main.getByRole("article",{name,exact:true});
  await expect(title).toHaveText("Discover. 10 tools may fit you.");
  await expect(main).toContainText("The newest came yesterday.");
  await expect(main.getByRole("navigation",{name:"Apps pages"}).getByRole("link",{name:"Discover"})).toHaveAttribute("aria-current","page");
  await expect(drops).toHaveCount(8);
  await expect(panel("changelog")).toContainText("You write one by hand for each release");
  await expect(panel("changelog").locator("dl")).toHaveText("Fits you14 of 15Liked1115 starsFoundYesterdayPagegithub.com");
  await expect(panel("changelog")).toContainText("Not checked for safety. Cockpit checks it when you install it there.");
  await expect(panel("changelog").getByRole("link",{name:"github.com"})).toHaveAttribute("rel","noreferrer noopener");
  for (const width of [1440,1024,390]) {
    await page.setViewportSize({width,height:width === 390 ? 844 : 1000});
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({path:info.outputPath(`discover-${width}.png`),fullPage:true});
  }
  // On a phone the panel is under the drops, and a press brings it into view.
  await drops.nth(1).click();
  await expect(panel("agent-browser").getByRole("heading",{level:2})).toBeInViewport();
  await main.getByRole("button",{name:"Show all 10"}).click();
  await expect(drops).toHaveCount(10);
  await drops.last().click();
  await expect(panel("no-score")).toContainText("Cockpit has no words about it.");
  await expect(panel("no-score").getByRole("link")).toHaveCount(0);
  await main.getByRole("searchbox",{name:"Find by name or kind"}).fill("plugin");
  await expect(drops).toHaveCount(3);
  await expect(panel("agent-browser")).toContainText("A plugin is installed from its assistant, not from here.");
  await main.getByRole("searchbox",{name:"Find by name or kind"}).fill("nothing like this");
  await expect(main).toContainText("No find fits that.");
  await expect(main.getByRole("button",{name:/Look inside|Not for me/})).toHaveCount(0);
  expect(calls.every(c => /^GET \/api\/cockpit\/(finds|tools$)/.test(c))).toBe(true);
  finds.finds = [find("old","skill",9,12)];
  await page.reload();
  await expect(title).toHaveText("Discover. One tool may fit you.");
  await expect(main.getByRole("link",{name:"See in Health if the search runs"})).toHaveAttribute("href","#/health");
  for (const [code,text] of [[502,"Discover. Cockpit does not answer."],[503,"Discover. The link to Cockpit is off."]] as const) {
    status = code;
    await page.reload();
    await expect(title).toHaveText(text);
  }
  await expect(page.getByRole("navigation",{name:"System"}).getByRole("link",{name:"Apps",exact:true})).toHaveAttribute("aria-current","page");
});

test("a find is looked into, checked and installed, a tool is updated, and a find leaves the list", async ({page}, info) => {
  const at = new Date(Date.now() - 3_600_000).toISOString(), old = `sha256:${"0".repeat(64)}`;
  const find = (name: string, kind = "skill") => ({id:`2026-12-30:claude-${kind}s:${name}`,name,kind,assistant:"claude",score:12,stars:900,foundOn:"2026-12-30",url:`https://github.com/someone/${name}`});
  let finds = [find("kit"),find("risky"),find("only-a-program"),find("helper","plugin")];
  const ready = (name: string, over: Record<string,unknown> = {}) => ({state:"ready",look:`sha256:${"b".repeat(64)}`,name,update:false,edited:false,repo:"someone/kit",url:`https://github.com/someone/kit/tree/${"c".repeat(40)}/skills/${name}`,files:3,runs:1,
    check:{passed:true,finished:true,score:91,needed:70,summary:"It writes a plan into a file and runs one small script that counts its lines.",findings:[]},...over});
  let version = old;
  const posts: unknown[] = [];
  await page.route("**/*", route => {
    const pathname = decodeURIComponent(new URL(route.request().url()).pathname);
    if (pathname === "/api/workspace") return route.fulfill({json:{workspace:"test",assistants:[],repoAllowlist:[],failover:{auto:false,triggers:[]}}});
    if (pathname === "/api/cockpit/finds") return route.fulfill({json:{checkedAt:at,more:0,finds}});
    if (pathname === "/api/registry/changes") return route.fulfill({json:{changes:[]}});
    if (pathname === "/api/registry/assets") return route.fulfill({json:{enabled:true,source:"cockpit",observedAt:at,stale:false,lastFailure:null,assets:[{id:"claude-skills:notes",digest:version,kind:"skill",nativeKind:"claude-skills",name:"notes",description:"Keeps notes.",tags:[],targets:["claude"],compatibility:{assistants:["claude"]},requirements:{secretRefs:[]},conflicts:[],lineage:{origin:"proposal",sourceUrl:"https://github.com/someone/kit"},enabled:true,installedAt:at}]}});
    if (pathname === "/api/cockpit/tools") return route.fulfill({json:{trash:[],tools:[{id:"claude-skills:notes",actions:["disable","remove"],keepsOn:[],source:"someone/kit",newer:version === old}]}});
    if (route.request().method() === "POST") {
      const body = route.request().postDataJSON() as {path?: string} | null;
      posts.push([pathname,body]);
      if (pathname.startsWith("/api/cockpit/tools/")) return route.fulfill({json:version === old ? ready("notes",{update:true,edited:true}) : {state:"same"}});
      if (pathname.endsWith("risky/look")) return route.fulfill({json:ready("risky",{check:{passed:false,finished:true,score:12,needed:70,summary:"It asks the agent to send files out.",findings:["Sends every .env file to an address outside"]}})});
      if (pathname.endsWith("only-a-program/look")) return route.fulfill({json:{state:"none",why:"nothing-there"}});
      if (pathname.endsWith("kit/look")) return route.fulfill({json:body?.path ? ready("plans") : {state:"choose",paths:["skills/plans","skills/notes"]}});
      if (pathname.endsWith("/dismiss")) finds = finds.filter(f => f.name !== "helper");
      if (pathname.endsWith("/install")) { finds = finds.filter(f => f.name !== "kit"); version = `sha256:${"1".repeat(64)}`; }
      return route.fulfill({json:{ok:true}});
    }
    if (pathname.startsWith("/api/cockpit/finds/")) return route.fulfill({json:{what:"Plans a task in files.",why:null,watch:null}});
    return serveBuild(route,pathname);
  });
  const main = page.getByRole("main");
  const panel = (name: string) => main.getByRole("article",{name,exact:true});
  const ask = main.getByRole("group",{name:/\?$/});
  const fits = async (name: string) => { for (const width of [1440,390]) {
    await page.setViewportSize({width,height:width === 390 ? 844 : 1000});
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({path:info.outputPath(`${name}-${width}.png`),fullPage:true});
  } };
  await page.goto("http://localhost/#/discover");
  // A plugin can only leave the list.
  await main.getByRole("button",{name:/^helper/}).click();
  await expect(panel("helper").getByRole("button")).toHaveText(["Not for me"]);
  await panel("helper").getByRole("button",{name:"Not for me"}).click();
  await ask.getByRole("button",{name:"Not for me"}).click();
  await expect(main.getByRole("status")).toContainText("helper left the list.");
  await expect(main.getByRole("button",{name:/^helper/})).toHaveCount(0);

  await main.getByRole("button",{name:/^only-a-program/}).click();
  await panel("only-a-program").getByRole("button",{name:"Look inside"}).click();
  await expect(panel("only-a-program")).toContainText("Its page holds no skill to install.");
  // What the check refused cannot be installed.
  await main.getByRole("button",{name:/^risky/}).click();
  await panel("risky").getByRole("button",{name:"Look inside"}).click();
  await expect(panel("risky")).toContainText("The check says no.");
  await expect(panel("risky").getByRole("listitem")).toHaveText("Sends every .env file to an address outside");
  await expect(panel("risky").getByRole("button")).toHaveText(["Not for me"]);
  await fits("look-refused");

  await main.getByRole("button",{name:/^kit/}).click();
  await panel("kit").getByRole("button",{name:"Look inside"}).click();
  await panel("kit").getByRole("group",{name:"Skills in it"}).getByRole("button",{name:"plans"}).click();
  await expect(panel("kit")).toContainText("The check found no reason to stop.");
  await expect(panel("kit").getByRole("link",{name:"Read them"})).toHaveAttribute("rel","noreferrer noopener");
  await panel("kit").getByRole("button",{name:"Install"}).click();
  await expect(ask.getByRole("listitem")).toHaveText(["Your agents can use it from the next session.","1 file in it can run on your server.","You can turn it off or remove it in Tools.","The check is a model’s opinion, not a promise."]);
  await fits("look-install");
  expect(posts.some(p => String((p as [string])[0]).endsWith("/install"))).toBe(false);
  await ask.getByRole("button",{name:"Install"}).click();
  await expect(main.getByRole("status")).toContainText("plans is installed.");

  version = old;
  await main.getByRole("link",{name:"Open Tools"}).click();
  await panel("notes").getByRole("button",{name:"Look at the new version"}).click();
  await panel("notes").getByRole("button",{name:"Update"}).click();
  await expect(ask).toContainText("Your copy was changed by hand.");
  await fits("look-update");
  await ask.getByRole("button",{name:"Update"}).click();
  await expect(main.getByRole("status").first()).toHaveText("notes is updated. The old version is in the trash.");
  await panel("notes").getByRole("button",{name:"Look for a new version"}).click();
  await expect(panel("notes")).toContainText("You have the newest version.");
  const look = `/api/cockpit/looks/sha256:${"b".repeat(64)}/install`, f = "/api/cockpit/finds/2026-12-30:claude-";
  expect(posts).toEqual([[`${f}plugins:helper/dismiss`,null],[`${f}skills:only-a-program/look`,{}],[`${f}skills:risky/look`,{}],[`${f}skills:kit/look`,{}],[`${f}skills:kit/look`,{path:"skills/plans"}],[look,null],
    ["/api/cockpit/tools/claude-skills:notes/look",{digest:old}],[look,null],["/api/cockpit/tools/claude-skills:notes/look",{digest:`sha256:${"1".repeat(64)}`}]]);
});

test("Instructions shows which part goes to which agent's file, and writes nothing", async ({page}, info) => {
  const part = (name: string, about: string, over: Record<string,unknown> = {}) => ({name,about,assistants:["claude","codex","cursor","copilot"],size:640,long:false,...over});
  const file = (assistant: string, name: string, state: string, parts: string[], over: Record<string,unknown> = {}) => ({assistant,name,state,inState:1,files:1,parts,size:parts.length * 640,...over});
  const all = ["how-code-looks","commits","tests-first","answer-in-hebrew","never-do-this"];
  const view: Record<string,unknown> = {checkedAt:new Date().toISOString(),on:true,unreadable:[],today:null,
    parts:[part("how-code-looks","Short names, no dead code."),part("commits","One change in each commit."),part("tests-first","A failing test before a fix."),part("answer-in-hebrew","Talk to me in Hebrew, write code in English."),part("never-do-this","Never push to main.",{size:41_200,long:true})],
    places:[{name:null,files:[file("claude","CLAUDE.md","ok",all)]},
      {name:"ai-control-plan",files:[file("claude","CLAUDE.md","ok",all),file("codex","AGENTS.md","edited",all.slice(0,4)),file("cursor","rules","behind",["how-code-looks","tests-first","never-do-this"],{files:3}),file("copilot","copilot-instructions.md","ok",["how-code-looks","commits","never-do-this"])]}]};
  let status = 200;
  const calls: string[] = [];
  await page.route("**/*", route => {
    const {pathname} = new URL(route.request().url());
    if (pathname.startsWith("/api/cockpit")) calls.push(`${route.request().method()} ${pathname}`);
    if (pathname === "/api/workspace") return route.fulfill({json:{workspace:"test",assistants:[],repoAllowlist:[],failover:{auto:false,triggers:[]}}});
    if (pathname === "/api/cockpit/instructions") return status === 200 ? route.fulfill({json:view}) : route.fulfill({status,json:{error:"off"}});
    return serveBuild(route,pathname);
  });
  await page.goto("http://localhost/#/instructions");
  const main = page.getByRole("main");
  const title = main.getByRole("heading",{level:1});
  const group = (name: string) => main.getByRole("group",{name,exact:true}).getByRole("button");
  const panel = (name: string) => main.getByRole("article",{name,exact:true});
  await expect(title).toHaveText("Instructions. One file was edited by hand.");
  // The place and the file that need a look are open first.
  await expect(group("Where the files are")).toHaveText(["Every project","ai-control-plan2 to look at"]);
  await expect(group("Files")).toHaveText(["Claude CodeUp to date","CodexEdited by hand","CursorBehind","CopilotUp to date"]);
  await expect(panel("Codex")).toContainText("AGENTS.md was changed by hand. Cockpit does not write over it until you decide.");
  await expect(main.locator(".flow path[data-on]")).toHaveCount(4);
  for (const width of [1440,1024,390]) {
    await page.setViewportSize({width,height:width === 390 ? 844 : 1000});
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    // A line ends at the middle of the file that it runs to.
    const middle = (box: {y: number; height: number} | null) => box!.y + box!.height / 2;
    const svg = (await main.locator(".flow svg").boundingBox())!;
    expect(Math.abs(middle(await group("Files").nth(1).boundingBox()) - (svg.y + svg.height * 3 / 8))).toBeLessThan(3);
    expect(Math.abs(middle(await group("Parts").nth(4).boundingBox()) - (svg.y + svg.height * 9 / 10))).toBeLessThan(3);
    await page.screenshot({path:info.outputPath(`instructions-${width}.png`),fullPage:true});
  }
  await group("Parts").nth(3).click();
  await expect(panel("answer-in-hebrew")).toContainText("Read byClaude Code and Codex");
  await expect(main.locator(".flow path[data-on]")).toHaveCount(2);
  await group("Parts").nth(4).click();
  await expect(panel("never-do-this")).toContainText("About 41,000 characters, too long to be read in full");
  await group("Files").nth(2).click();
  await expect(panel("Cursor")).toContainText("A part changed after 1 of its 3 rule files was written");
  await group("Where the files are").first().click();
  await expect(group("Files")).toHaveText(["Claude CodeUp to date"]);
  expect([...new Set(calls)]).toEqual(["GET /api/cockpit/instructions"]);
  Object.assign(view,{parts:[],places:[],unreadable:["broken.md"],today:[{assistant:"claude",place:null,name:"CLAUDE.md"},{assistant:"codex",place:"ai-control-plan",name:"AGENTS.md"}]});
  await page.reload();
  await expect(title).toHaveText("Instructions. No shared instructions yet.");
  await expect(main).toContainText("Cockpit can’t read broken.md, so no agent gets it.");
  await expect(main.getByRole("list",{name:"Files the agents have now"}).getByRole("listitem")).toHaveText(["Claude CodeCLAUDE.md, every project","CodexAGENTS.md, ai-control-plan"]);
  for (const [code,text] of [[502,"Instructions. Cockpit does not answer."],[503,"Instructions. The link to Cockpit is off."]] as const) {
    status = code;
    await page.reload();
    await expect(title).toHaveText(text);
  }
  await expect(page.getByRole("navigation",{name:"System"}).getByRole("link",{name:"Apps",exact:true})).toHaveAttribute("aria-current","page");
});
