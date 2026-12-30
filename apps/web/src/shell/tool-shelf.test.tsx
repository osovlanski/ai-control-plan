import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Tools } from "./Tools.js";
import { appOf, assistants, beadLayout, changeFacts, failureText, freshChanges, onShelf, toolLabel, toolOrigin, toolReach, toolsHeadline, toolState, trashKind, type Tool } from "./tool-shelf.js";

const NOW = Date.parse("2026-12-30T08:00:00Z");
const daysAgo = (n: number) => new Date(NOW - n * 86_400_000).toISOString();
const tool = (id: string, over: Partial<Tool> = {}): Tool => ({
  id, digest: `sha256:${"0".repeat(64)}`, kind: "skill", nativeKind: "claude-skills", name: id.split(":").at(-1)!, description: "", tags: [], targets: ["claude"],
  compatibility: { assistants: [] }, requirements: { secretRefs: [] }, conflicts: [], lineage: { origin: "unknown" }, enabled: true, installedAt: daysAgo(30), ...over,
});
const mcp = (over: Partial<NonNullable<Tool["mcp"]>>) => tool("mcp:x", { kind: "mcp_server", mcp: { transport: "stdio", env: {}, ...over } });

describe("what changed lately", () => {
  it("keeps the newest change of the last seven days, and no removal", () => {
    const fresh = freshChanges([
      { asset_id: "a", change: "digest_changed", observed_at: daysAgo(1) }, { asset_id: "a", change: "added", observed_at: daysAgo(2) },
      { asset_id: "b", change: "added", observed_at: daysAgo(6) }, { asset_id: "c", change: "removed", observed_at: daysAgo(1) },
      { asset_id: "d", change: "added", observed_at: daysAgo(8) },
    ], NOW);
    expect([...fresh]).toEqual([["a", { word: "Changed", at: daysAgo(1) }], ["b", { word: "Added", at: daysAgo(6) }]]);
  });
  it("puts what changed first and what is off last, also when it changed", () => {
    const tools = [tool("off", { enabled: false }), tool("beta"), tool("alpha"), tool("new"), tool("rule", { kind: "rule" })];
    const fresh = freshChanges(["new", "off"].map(asset_id => ({ asset_id, change: "added" as const, observed_at: daysAgo(1) })), NOW);
    expect(onShelf(tools, "skill", fresh).map(t => t.id)).toEqual(["new", "alpha", "beta", "off"]);
    expect(toolState(tools[0]!, fresh)).toBe("off");
  });
});

describe("what one tool says", () => {
  it("names the assistants once each, and keeps an id it does not know", () => {
    expect(assistants(tool("a", { targets: ["claude", "claude-code", "codex", "other"] }))).toBe("Claude Code, Codex, other");
  });
  it("says whose it is only when two have the same name", () => {
    const shelf = [tool("claude-hooks:guard"), tool("codex-hooks:guard", { targets: ["codex"] }), tool("claude-hooks:solo")];
    expect(shelf.map(t => toolLabel(t, shelf))).toEqual(["guard (Claude Code)", "guard (Codex)", "solo"]);
  });
  it("says what runs code or connects out, and nothing for text", () => {
    expect(toolReach(tool("a"))).toBeNull();
    expect(toolReach(tool("a", { kind: "hook" }))).toBe("Runs code on your server");
    expect(toolReach(tool("a", { kind: "plugin" }))).toBe("Can run code on your server");
    expect(toolReach(mcp({}))).toBe("Runs code on your server");
    expect(toolReach(mcp({ transport: "remote", url: "https://mcp.example.com/sse?x=1" }))).toBe("Connects to mcp.example.com");
    expect(toolReach(mcp({ transport: "remote", url: "***" }))).toBe("Connects to an address outside");
  });
  it("names the app it came with, and where it is from when Cockpit knows", () => {
    expect(appOf(tool("a"))).toBeNull();
    expect(appOf(tool("a", { installedAgent: { manifest: { name: "DIY" } } }))).toBe("DIY");
    expect(toolOrigin(tool("a"))).toBeNull();
    expect(toolOrigin(tool("a", { lineage: { origin: "proposal", sourceUrl: "https://github.com/x/y" } }))).toBe("A proposal you accepted, github.com");
  });
});

describe("what a change does, before it is made", () => {
  it("says who loses it, whose copy stays, and that a removal can be taken back", () => {
    const skill = tool("a", { targets: ["claude", "cursor", "codex"] });
    expect(changeFacts(skill, "disable", ["codex"])).toEqual(["Claude Code, Cursor will not use it from the next session.", "Codex keeps its own copy on."]);
    expect(changeFacts(skill, "remove", ["codex"])).toEqual(["It leaves Claude Code, Cursor, Codex.", "It goes to the trash on your server, and you can put it back here."]);
    expect(changeFacts(skill, "enable", [])).toEqual(["Claude Code, Cursor, Codex can use it from the next session."]);
  });
  it("warns that a hook can be a safety check, and what starts running", () => {
    const hook = tool("claude-hooks:guard", { kind: "hook" });
    for (const action of ["disable", "remove"] as const) expect(changeFacts(hook, action, []).join(" ")).toContain("safety check");
    expect(changeFacts(hook, "enable", []).join(" ")).toContain("runs code on your server");
    expect(changeFacts(mcp({ transport: "remote", url: "https://x.example.com" }), "enable", []).join(" ")).toContain("connects to an address outside");
  });
  it("uses the shelves' words in the trash", () => {
    expect(["instruction", "hook", "something"].map(trashKind)).toEqual(["Rule", "Hook", "Tool"]);
  });
});

describe("the Tools page", () => {
  const at = daysAgo(0);
  it("counts what is on, and tells an empty list from one it could not read", () => {
    const line = (assets: Tool[], over = {}) => toolsHeadline({ enabled: true, observedAt: at, assets, ...over }, false);
    expect(toolsHeadline(undefined, false)).toBe("Reading tools…");
    expect(toolsHeadline(undefined, true)).toBe("Tools can’t be read.");
    expect(line([], { enabled: false, observedAt: null })).toBe("Cockpit is not connected.");
    expect(line([], { observedAt: null })).toBe("Nothing read from Cockpit yet.");
    expect(line([])).toBe("No tools yet.");
    expect(line([tool("a"), tool("b")])).toBe("All 2 tools are on.");
    expect(line([tool("a"), tool("b"), tool("c", { enabled: false })])).toBe("2 of 3 tools are on.");
    expect(line([tool("a"), tool("b", { enabled: false })])).toBe("1 of 2 tools is on.");
    expect(line([tool("a", { enabled: false })])).toBe("One tool, and it is off.");
  });
  it("puts a failed read in words", () => {
    expect(failureText("timeout")).toBe("Cockpit did not answer.");
    expect(failureText("unauthenticated")).toContain("key");
    expect(failureText("invalid_response")).toContain("can’t read");
  });
  it("never puts more beads in a jar than fit", () => {
    for (const n of [0, 1, 20, 21, 48, 49, 88, 900]) {
      const { size, perRow, shown } = beadLayout(n);
      expect(shown).toBe(Math.min(n, 88));
      expect(10 + (Math.ceil(shown / perRow) - 1) * size * .66 + size * .75).toBeLessThan(88);
    }
  });
  it("opens while the list is still being read, beside Apps", () => {
    const html = renderToStaticMarkup(<Tools />);
    expect(html).toContain("Reading tools…");
    expect(html).toContain('<a href="#/tools" aria-current="page">Tools</a>');
    expect(html).not.toContain("No tools yet");
  });
});
