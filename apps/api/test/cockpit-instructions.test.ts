import { afterEach, expect, it, vi } from "vitest";
import { readInstructions, readToday } from "../src/modules/cockpit-instructions.js";
import type { RegistryFederation } from "../src/modules/registry-federation.js";
import { bootRig } from "./helpers/composer-cockpit.js";

const HOME = "/home/someone", REPO = `${HOME}/work/shop`;
const part = (name: string, over = {}) => ({ name, file: `${name}.md`, description: `About ${name}.`, applies: ["claude", "codex", "cursor"], scope: "repo", priority: 100, bytes: 400, oversized: false, ...over });
const target = (assistant: string, status: string, path: string, over = {}) => ({ assistant, scope: "repo", repo: REPO, path: `${REPO}/${path}`, shape: "block", fragments: ["tests", "commits"], status, bytes: 800, ...over });
const context = {
  enabled: true, dir: `${HOME}/cockpit/ai`, exists: true, maxBytes: 40000, assistants: ["claude", "codex", "cursor"], repos: [REPO], clean: false,
  fragments: [part("tests"), part("commits", { oversized: true, applies: ["claude", "newcomer"] })],
  targets: [
    { ...target("claude", "clean", "x"), scope: "global", repo: undefined, path: `${HOME}/.claude/CLAUDE.md`, fragments: ["tests"] },
    target("codex", "drifted-local", "AGENTS.md"), target("claude", "clean", "CLAUDE.md"),
    target("cursor", "clean", ".cursor/rules/cockpit-tests.mdc", { fragments: ["tests"] }), target("cursor", "outdated", ".cursor/rules/cockpit-commits.mdc", { fragments: ["commits"] }), target("cursor", "orphan", ".cursor/rules/cockpit-old.mdc", { fragments: [], bytes: 0 }),
    target("claude", "a new state", "CLAUDE.md"), target("newcomer", "clean", "NEW.md"),
  ],
  warnings: [`${REPO}/CLAUDE.md: too long`], errors: [{ file: "broken.md", error: `can't read ${HOME}/broken.md` }],
};
const importable = { sources: [
  { path: `${HOME}/.claude/CLAUDE.md`, assistant: "claude", scope: "global", name: "global-claude", taken: false },
  { path: `${REPO}/.cursor/rules/a.mdc`, assistant: "cursor", scope: "repo", repo: REPO, name: "a", taken: false }, { path: `${REPO}/.cursor/rules/b.mdc`, assistant: "cursor", scope: "repo", repo: REPO, name: "b", taken: false },
] };
afterEach(() => vi.unstubAllGlobals());

it("gives each place its files, with Cursor's rules as one row in the state that needs a person most", () => {
  const read = readInstructions(context)!;
  expect(read.places.map(p => [p.name, p.files.map(f => [f.assistant, f.name, f.state, f.inState, f.files])])).toEqual([
    [null, [["claude", "CLAUDE.md", "ok", 1, 1]]],
    ["shop", [["claude", "CLAUDE.md", "ok", 1, 1], ["codex", "AGENTS.md", "edited", 1, 1], ["cursor", "rules", "behind", 1, 3]]],
  ]);
  expect(read.places[1]!.files[2]).toMatchObject({ parts: ["tests", "commits"], size: 1600 });
  expect(read.parts).toEqual([{ name: "tests", about: "About tests.", assistants: ["claude", "codex", "cursor"], size: 400, long: false }, { name: "commits", about: "About commits.", assistants: ["claude"], size: 400, long: true }]);
  expect(read.unreadable).toEqual(["broken.md"]);
  expect(JSON.stringify(read)).not.toContain("someone");
  expect([readInstructions(undefined), readInstructions({ fragments: [] })]).toEqual([null, null]);
});

it("names the files each agent has today", () => {
  expect(readToday(importable)).toEqual([{ assistant: "claude", place: null, name: "CLAUDE.md" }, { assistant: "cursor", place: "shop", name: "rules" }]);
  expect(readToday(undefined)).toBeNull();
});

it("serves the page with registry.read, asks for today's files only while no part is written, and only reads", async () => {
  const federation = { read: () => ({ enabled: true, stale: false, snapshotDigest: null, assets: [] }), sync: async () => ({ ok: true }), recentChanges: () => [] } as unknown as RegistryFederation;
  const rig = await bootRig({ serverDeps: { registryFederation: federation } });
  let answer: unknown;
  const asked: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: URL, init?: RequestInit) => {
    asked.push(`${init?.method ?? "GET"} ${url.pathname}`);
    if (!answer) throw new TypeError("fetch failed");
    return Response.json(url.pathname === "/api/context" ? answer : importable);
  }));
  try {
    const get = () => rig.built.app.inject({ url: "/api/cockpit/instructions", headers: rig.auth() });
    expect((await get()).statusCode).toBe(502);
    answer = context;
    const full = await get();
    expect(full.json()).toMatchObject({ on: true, today: null, places: [{ name: null }, { name: "shop" }] });
    expect(full.body).not.toContain("someone");
    answer = { ...context, fragments: [], targets: [], errors: [] };
    expect((await get()).json()).toMatchObject({ parts: [], places: [], today: [{ name: "CLAUDE.md" }, { place: "shop" }] });
    expect(asked).toEqual(["GET /api/context", "GET /api/context", "GET /api/context", "GET /api/context/importable"]);
    expect((await rig.built.app.inject({ url: "/api/cockpit/instructions" })).statusCode).toBe(401);
  } finally {
    await rig.built.orchestrator.shutdown();
    await rig.close();
  }
});
