import { afterEach, expect, it, vi } from "vitest";
import { isFindId, plainWords, readFinds, readFindWords } from "../src/modules/cockpit-finds.js";
import type { RegistryFederation } from "../src/modules/registry-federation.js";
import { bootRig } from "./helpers/composer-cockpit.js";

const find = (id: string, over = {}) => ({ id, status: "pending", hasInstalled: false, score: 11, stars: 1115, sourceUrl: "https://github.com/someone/tool?tab=readme#install", destinationPath: "/home/someone/.claude/skills", ...over });
const proposals = { proposals: [
  find("2026-12-29:claude-plugins:agent-browser.md"),
  find("2026-12-20:claude-plugins:agent-browser.md", { score: 9 }),
  find("2026-12-28:claude-skills:changelog", { score: 14, sourceUrl: "http://plain.example/x" }),
  find("2026-12-28:cursor-rules:tidy.mdc", { score: undefined, stars: undefined, sourceUrl: undefined }),
  find("2026-12-28:claude-hooks:have-it.md", { hasInstalled: true }), find("2026-12-28:claude-hooks:no.md", { status: "rejected" }),
  find("2026-12-28:claude-skills:../../etc"), find("2026-12-28:new-kind:x"),
] };
const content = `# agent-browser

\`\`\`
CANDIDATE
Source: Marketplace
Score: 11/15
Rationale: The dashboard at /home/someone/work/cockpit is checked with curl,
which can't see a page.
\`\`\`

## What it is

A CLI that lets an agent **drive** a [real browser](https://example.com/long/path).

It has more.

## Risk / cost

- **Heavy:** a browser is a big dependency.
- Check https://github.com/a/b first.

## Install
`;
afterEach(() => vi.unstubAllGlobals());

it("lists what waits, the best fit first, and each find once", () => {
  const read = readFinds(proposals)!;
  expect(read.finds.map(f => [f.name, f.kind, f.assistant, f.score, f.foundOn])).toEqual([
    ["changelog", "skill", "claude", 14, "2026-12-28"], ["agent-browser", "plugin", "claude", 11, "2026-12-29"], ["tidy", "rule", "cursor", null, "2026-12-28"]]);
  // Only a secure page is a link, and without what may track the reader.
  expect(read.finds.map(f => f.url)).toEqual([null, "https://github.com/someone/tool", null]);
  expect(JSON.stringify(read)).not.toContain("/home/");
  expect(readFinds({ proposals: Array.from({ length: 203 }, (_, i) => find(`2026-12-28:claude-skills:s${i}`)) })!.more).toBe(3);
  expect([readFinds(undefined), readFinds({})]).toEqual([null, null]);
});

it("takes short plain words out of the text of a find", () => {
  expect(readFindWords({ candidateContent: content })).toEqual({
    what: "A CLI that lets an agent drive a real browser.",
    why: "The dashboard at cockpit is checked with curl, which can't see a page.",
    watch: "Heavy: a browser is a big dependency. Check github.com first.",
  });
  expect(readFindWords({ candidateContent: "---\nname: x\ndescription: Writes a changelog.\n---\n# x\n" })).toEqual({ what: "Writes a changelog.", why: null, watch: null });
  expect(readFindWords({ candidateContent: null })).toBeNull();
  expect(plainWords(`${"One short sentence. ".repeat(40)}`)!.endsWith("sentence.")).toBe(true);
  expect(plainWords("word ".repeat(200))!.endsWith("word…")).toBe(true);
});

it("asks Cockpit only for a find by its own kind of name", () => {
  expect(["2026-12-29:claude-plugins:agent-browser.md", "2026-12-28:claude-skills:changelog"].every(isFindId)).toBe(true);
  expect(["../status", "2026-12-29:claude-plugins:../x", "2026-12-29:claude-plugins:.accepted", "memory:p1", "2026-12-29:claude-plugins:a/b", ""].some(isFindId)).toBe(false);
});

it("serves the list and one find with registry.read, and only reads", async () => {
  const federation = { read: () => ({ enabled: true, stale: false, snapshotDigest: null, assets: [] }), sync: async () => ({ ok: true }), recentChanges: () => [] } as unknown as RegistryFederation;
  const rig = await bootRig({ serverDeps: { registryFederation: federation } });
  let up = false;
  const asked: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: URL, init?: RequestInit) => {
    asked.push(`${init?.method ?? "GET"} ${decodeURIComponent(url.pathname)}`);
    if (!up) throw new TypeError("fetch failed");
    return Response.json(url.pathname === "/api/proposals" ? proposals : { candidateContent: content, installedContent: "a secret file" });
  }));
  try {
    const get = (url: string) => rig.built.app.inject({ url, headers: rig.auth() });
    expect((await get("/api/cockpit/finds")).statusCode).toBe(502);
    up = true;
    expect((await get("/api/cockpit/finds")).json()).toMatchObject({ more: 0, finds: [{ name: "changelog" }, { name: "agent-browser" }, { name: "tidy" }] });
    const one = await get(`/api/cockpit/finds/${encodeURIComponent("2026-12-29:claude-plugins:agent-browser.md")}`);
    expect(one.json()).toMatchObject({ what: "A CLI that lets an agent drive a real browser." });
    expect(one.body).not.toContain("secret");
    expect((await get("/api/cockpit/finds/memory%3Ap1")).statusCode).toBe(404);
    expect(asked).toEqual(["GET /api/proposals", "GET /api/proposals", "GET /api/proposals/2026-12-29:claude-plugins:agent-browser.md"]);
    expect((await rig.built.app.inject({ url: "/api/cockpit/finds" })).statusCode).toBe(401);
  } finally {
    await rig.built.orchestrator.shutdown();
    await rig.close();
  }
});
