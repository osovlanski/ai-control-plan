import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { DraftComposition } from "./api.js";
import { goalTitle } from "./goal-title.js";
import { agentChoice, appDecision, appLabel, appOff, lastMission, limitLines, profileName, withApp } from "./plus-menu.js";
import { PlusMenu } from "./PlusMenu.js";

const DIY = { id: "diy", name: "DIY Agent" };
const composed = (...ids: string[]) => ({ specDraft: { assets: { skills: ids.map(id => ({ id, digest: "d", allowlisted: true })), mcp_servers: ids.map(id => ({ id: id.replace("installed.skill:", "installed.") + ".server" })), subagents: [] } } }) as unknown as DraftComposition;

describe("an app asked for in the + menu", () => {
  it("is named in the last line, so the plane matches it and the title stays what was asked", () => {
    expect(appLabel(DIY)).toBe("DIY");
    expect(withApp("Plan a shelf", null)).toBe("Plan a shelf");
    expect(withApp("Plan a shelf", DIY)).toBe("Plan a shelf\n\nUse the DIY agent.");
    expect(goalTitle(withApp("Plan a shelf", DIY))).toBe("Plan a shelf");
  });
  it("stops a mission that would run without it, and only that", () => {
    const chosen = { chosen: "personal-codex" };
    expect(appDecision(null, null, chosen)).toBeUndefined();
    expect(appDecision(DIY, composed("installed.skill:diy"), chosen)).toBeUndefined();
    const missingServer = composed("installed.skill:diy");
    missingServer.specDraft!.assets.mcp_servers = [];
    for (const without of [missingServer, null, { specDraft: null }, composed("installed.skill:zuzim")]) {
      const stop = appDecision(DIY, without, chosen);
      expect(stop?.kind === "preview" && stop.reason).toMatch(/asked for DIY, and on Codex .*nothing started/);
    }
  });
  it("can be picked only when missions can use it", () => {
    const on = { enabled: true, pinned: true, runtimes: ["claude-code"] };
    expect(appOff(on)).toBeNull();
    expect(appOff({ ...on, enabled: false })).toMatch(/^Off/);
    expect(appOff({ ...on, pinned: false })).toMatch(/not approved/);
    expect(appOff({ ...on, runtimes: [] })).toMatch(/No agent/);
  });
});

describe("the words of the + menu", () => {
  it("names an agent by its product, and by its ID when two would read the same", () => {
    const agents = [{ id: "personal-claude", provider: "anthropic", enabled: true }, { id: "personal-codex", provider: "openai", enabled: true }];
    expect(agentChoice("personal-claude", agents)).toBe("Claude");
    expect(agentChoice("personal-codex", [...agents, { id: "codex-openrouter", provider: "openrouter", enabled: true }])).toBe("personal-codex");
    expect(agentChoice("personal-codex", [...agents, { id: "codex-openrouter", provider: "openrouter", enabled: false }])).toBe("Codex");
    expect(profileName("auto")).toBe("Automatic");
    expect(profileName("some-new-profile")).toBe("some new profile");
  });
  it("counts the limits a mission gets, not the empty lines", () => expect(limitLines(" a \n\n b\n")).toEqual(["a", "b"]));
  it("says when a repository was last used, by its path or by the alias a private link shows", () => {
    const now = Date.parse("2026-12-30T12:00:00Z");
    const tasks = [{ repoPath: "/srv/repos/cockpit", createdAt: "2026-12-20T12:00:00Z" }, { repoPath: "/srv/repos/cockpit", createdAt: "2026-12-30T11:00:00Z" }, { repoPath: null, createdAt: "2026-12-30T11:30:00Z" }];
    expect(lastMission("cockpit", tasks, now)).toMatch(/^Last mission today at /);
    expect(lastMission("/srv/repos/cockpit", tasks, now)).toMatch(/^Last mission today at /);
    expect(lastMission("dogfood-cockpit", tasks, now)).toBeUndefined();
  });
});

describe("the + menu", () => {
  const ref = { current: null };
  const nothing = () => {};
  const html = (over: Partial<Parameters<typeof PlusMenu>[0]> = {}) => renderToStaticMarkup(<PlusMenu id="m" level="root" onLevel={nothing} onClose={nothing} anchor={ref} trigger={ref}
    repos={["/r/one", "/r/chat"]} repoPath="/r/one" asksFreely onRepo={nothing} app={null} onApp={nothing} agents={[{ id: "personal-claude", provider: "anthropic", enabled: true }]} asked="" profile="auto" onAgent={nothing}
    limits={"a\nb"} onLimits={nothing} help={null} {...over} />);
  it("shows on every row what it is for and what is set", () => {
    const rows = [...html().matchAll(/role="menuitem"[\s\S]*?<\/button>/g)].map(m => m[0].replace(/^[^>]*>|<svg[\s\S]*?<\/svg>/g, "").replace(/<[^>]+>/g, "|").replace(/\|+/g, "|"));
    expect(rows).toEqual(["|Repository|Where the work happens|one|", "|App|Bring in an app you installed|", "|Agent|Who does it, or what to save|Automatic|", "|Limits|What it must keep or avoid|2 set|"]);
  });
  it("checks one choice on a level, and leaves the place for questions out of the repositories", () => {
    const repository = html({ level: "repository" });
    expect(repository.match(/aria-checked="true"/g)).toHaveLength(1);
    expect(repository).not.toContain(">chat<");
    expect(html({ level: "agent", asked: "personal-claude" }).match(/aria-checked="true"[\s\S]*?<strong[^>]*>([^<]+)/)?.[1]).toBe("Claude");
  });
});
