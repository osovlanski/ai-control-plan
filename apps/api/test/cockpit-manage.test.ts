import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { readLook, readPowers } from "../src/modules/cockpit-manage.js";
import type { RegistryFederation } from "../src/modules/registry-federation.js";
import { bootRig } from "./helpers/composer-cockpit.js";

const digest = `sha256:${"a".repeat(64)}`;
const answer = {
  schemaVersion: "1.0",
  tools: [
    { id: "claude-skills:tdd", enabled: true, actions: ["disable", "remove", "erase"], keepsOn: ["codex", "/home/someone"] },
    { id: "../x", enabled: true, actions: ["remove"], keepsOn: [] },
  ],
  trash: [{ id: "claude-skills:old-1767000000000", assetId: "claude-skills:old", name: "old", kind: "skill", removedAt: "2025-12-29T09:20:00.000Z", assistants: ["claude"], path: "/home/someone/.claude" }],
};
const powers = {
  tools: [{ id: "claude-skills:tdd", actions: ["disable", "remove"], keepsOn: ["codex"] }],
  trash: [{ id: "claude-skills:old-1767000000000", name: "old", kind: "skill", removedAt: "2025-12-29T09:20:00.000Z", assistants: ["claude"] }],
};

const lookId = `sha256:${"b".repeat(64)}`, commit = "c".repeat(40);
const ready = {
  schemaVersion: "1.0", state: "ready", look: lookId, name: "notes", update: false, edited: false, repo: "someone/kit", path: "skills/my notes", commit,
  files: [{ path: "SKILL.md", size: 10, runs: false }, { path: "run.sh", size: 5, runs: true }],
  check: { passed: true, finished: true, score: 91.6, threshold: 70, summary: "It\n reads  files.", findings: [{ severity: "low", issue: "Asks for a folder" }, { severity: "low" }] },
};
const seen = {
  state: "ready", look: lookId, name: "notes", update: false, edited: false, repo: "someone/kit", url: `https://github.com/someone/kit/tree/${commit}/skills/my%20notes`, files: 2, runs: 1,
  check: { passed: true, finished: true, score: 92, needed: 70, summary: "It reads files.", findings: ["Asks for a folder"] },
};

const dirs: string[] = [];
const folder = () => { const dir = mkdtempSync(join(tmpdir(), "cockpit-manage-")); dirs.push(dir); return dir; };
afterEach(() => { vi.unstubAllGlobals(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

it("keeps known actions, ids and words, and says null for a version it does not know", () => {
  expect(readPowers(answer)).toEqual(powers);
  const published = (source: unknown, update?: unknown) => readPowers({ ...answer, tools: [{ ...answer.tools[0], source, update }] })!.tools[0];
  expect(published("someone/kit", true)).toEqual({ ...powers.tools[0], source: "someone/kit", newer: true });
  expect(published("https://elsewhere.example", true)).toEqual(powers.tools[0]);
  for (const other of [null, "text", {}, { ...answer, schemaVersion: "2.0" }, { ...answer, trash: null }]) expect(readPowers(other)).toBeNull();
});

it("reads a look field by field, and offers nothing from an answer it does not know", () => {
  expect(readLook(ready)).toEqual(seen);
  expect(readLook({ ...ready, check: null })).toMatchObject({ state: "ready", check: null });
  expect(readLook({ ...ready, path: "../../other" })).toMatchObject({ url: `https://github.com/someone/kit/tree/${commit}` });
  for (const over of [{ schemaVersion: "2.0" }, { look: "x" }, { repo: "a/b/c" }, { commit: "main" }, { files: [] }, { check: "fine" }, { name: "../x" }, { state: "other" }]) expect(readLook({ ...ready, ...over })).toBeNull();
  expect(readLook({ schemaVersion: "1.0", state: "same" })).toEqual({ state: "same" });
  expect(readLook({ schemaVersion: "1.0", state: "choose", paths: ["skills/a", 4] })).toEqual({ state: "choose", paths: ["skills/a"] });
  expect(readLook({ schemaVersion: "1.0", state: "none", why: "too-big" })).toEqual({ state: "none", why: "too-big" });
  expect(readLook({ schemaVersion: "1.0", state: "none", why: "/home/someone" })).toEqual({ state: "none", why: "unreadable" });
});

it("takes the token file as an absolute path that is not the registry's", () => {
  const home = folder();
  mkdirSync(join(home, "personal"));
  const load = (path: string) => {
    writeFileSync(join(home, "personal", "config.yaml"), `registry:\n  cockpit:\n    tokenPath: /srv/registry-token\n    manageTokenPath: ${path}\n`);
    return loadConfig({ AGENT_PLANE_HOME: home }).registry.cockpit.manageTokenPath;
  };
  expect(load("/srv/manage-token")).toBe("/srv/manage-token");
  expect(() => load("manage-token")).toThrow("manageTokenPath must be an absolute path");
  expect(() => load("/srv/registry-token")).toThrow("must not be the registry's own");
});

it("changes a tool by the digest that was shown, with its own token, reads the list again, and passes no text of Cockpit on", async () => {
  const tokenPath = join(folder(), "manage-token");
  writeFileSync(tokenPath, `${"m".repeat(43)}\n`, { mode: 0o600 });
  const sync = vi.fn(async () => ({ ok: true }));
  const federation = { read: () => ({ enabled: true, stale: false, snapshotDigest: null, assets: [] }), sync, recentChanges: () => [] } as unknown as RegistryFederation;
  const rig = await bootRig({ serverDeps: { registryFederation: federation }, configure: c => { c.registry.cockpit.manageTokenPath = tokenPath; } });
  const asked: Array<[string, string, unknown, unknown]> = [];
  let status = 200, up = true;
  vi.stubGlobal("fetch", vi.fn(async (url: URL, init: RequestInit) => {
    asked.push([init.method ?? "GET", url.pathname, new Headers(init.headers).get("authorization"), init.body ? JSON.parse(init.body as string) : undefined]);
    if (!up) throw new TypeError("fetch failed");
    return init.method ? Response.json({ error: { message: "/home/someone" } }, { status }) : Response.json(answer);
  }));
  try {
    const send = (url: string, payload?: object) => rig.built.app.inject({ method: "POST", url, headers: rig.auth(), ...(payload ? { payload } : {}) });
    const seen = await rig.built.app.inject({ url: "/api/cockpit/tools", headers: rig.auth() });
    expect(seen.json()).toEqual(powers);
    expect((await rig.built.app.inject({ url: "/api/cockpit/tools" })).statusCode).toBe(401);

    const tool = "/api/cockpit/tools/claude-skills%3Atdd";
    expect((await send(`${tool}/remove`)).statusCode).toBe(400);
    expect((await send(`${tool}/erase`, { digest })).statusCode).toBe(404);
    expect((await send("/api/cockpit/tools/..%2Fx/remove", { digest })).statusCode).toBe(404);
    expect(asked).toHaveLength(1);

    asked.length = 0;
    expect((await send(`${tool}/remove`, { digest })).json()).toEqual({ ok: true });
    expect((await send("/api/cockpit/trash/claude-skills%3Atdd-1767000000000/restore")).json()).toEqual({ ok: true });
    const bearer = `Bearer ${"m".repeat(43)}`;
    expect(asked).toEqual([
      ["POST", "/api/v1/manage/tools/claude-skills%3Atdd/remove", bearer, { digest }],
      ["POST", "/api/v1/manage/trash/claude-skills%3Atdd-1767000000000/restore", bearer, {}],
    ]);
    expect(sync).toHaveBeenCalledTimes(2);

    for (const [answered, code, word] of [[409, 409, "Nothing was done"], [404, 404, "no longer has it"], [401, 502, "refused"], [500, 502, "refused"]] as const) {
      status = answered;
      const refused = await send(`${tool}/disable`, { digest });
      expect([refused.statusCode, refused.json().error]).toEqual([code, expect.stringContaining(word)]);
      expect(refused.body).not.toContain("someone");
    }
    // The page's copy may be why it was refused, so it is read again then too.
    expect(sync).toHaveBeenCalledTimes(6);
    up = false;
    expect((await send(`${tool}/disable`, { digest })).statusCode).toBe(502);
    expect((await rig.built.app.inject({ url: "/api/cockpit/tools", headers: rig.auth() })).statusCode).toBe(502);
  } finally {
    await rig.built.orchestrator.shutdown();
    await rig.close();
  }
});

it("looks inside a find and a tool, installs by the look that was shown, and takes a find off the list", async () => {
  const tokenPath = join(folder(), "manage-token");
  writeFileSync(tokenPath, `${"m".repeat(43)}\n`, { mode: 0o600 });
  const sync = vi.fn(async () => ({ ok: true }));
  const federation = { read: () => ({ enabled: true, stale: false, snapshotDigest: null, assets: [] }), sync, recentChanges: () => [] } as unknown as RegistryFederation;
  const rig = await bootRig({ serverDeps: { registryFederation: federation }, configure: c => { c.registry.cockpit.manageTokenPath = tokenPath; } });
  const asked: Array<[string, unknown]> = [];
  let answered: () => Response = () => Response.json(ready);
  vi.stubGlobal("fetch", vi.fn(async (url: URL, init: RequestInit) => { asked.push([decodeURIComponent(url.pathname), JSON.parse(init.body as string)]); return answered(); }));
  try {
    const send = (url: string, payload?: object) => rig.built.app.inject({ method: "POST", url, headers: rig.auth(), ...(payload ? { payload } : {}) });
    const find = "/api/cockpit/finds/2026-12-01%3Aclaude-skills%3Anotes", install = `/api/cockpit/looks/${encodeURIComponent(lookId)}/install`;
    expect((await send("/api/cockpit/finds/..%2Fx/look")).statusCode).toBe(404);
    expect((await send("/api/cockpit/finds/..%2Fx/dismiss")).statusCode).toBe(404);
    expect((await send(`${find}/look`, { path: 4 })).statusCode).toBe(400);
    expect((await send("/api/cockpit/tools/claude-skills%3Atdd/look")).statusCode).toBe(400);
    expect((await send("/api/cockpit/looks/latest/install")).statusCode).toBe(404);
    expect(asked).toEqual([]);

    expect((await send(`${find}/look`)).json()).toEqual(seen);
    await send(`${find}/look`, { path: "skills/notes" });
    await send("/api/cockpit/tools/claude-skills%3Atdd/look", { digest });
    expect(sync).not.toHaveBeenCalled();
    expect((await send(install)).json()).toEqual({ ok: true });
    expect((await send(`${find}/dismiss`)).json()).toEqual({ ok: true });
    expect(sync).toHaveBeenCalledTimes(2);
    const at = "/api/v1/manage/finds/2026-12-01:claude-skills:notes";
    expect(asked).toEqual([[`${at}/look`, {}], [`${at}/look`, { path: "skills/notes" }], ["/api/v1/manage/tools/claude-skills:tdd/look", { digest }],
      [`/api/v1/manage/looks/${lookId}/install`, {}], [`${at}/dismiss`, {}]]);

    for (const [status, code] of [[409, 409], [404, 404], [500, 502], [200, 502]] as const) {
      answered = () => Response.json({ error: { message: "/home/someone" } }, { status });
      const refused = await send(`${find}/look`);
      expect(refused.statusCode).toBe(code);
      expect(refused.body).not.toContain("someone");
    }
    answered = () => Response.json({}, { status: 409 });
    expect((await send(install)).json().error).toContain("Nothing was installed.");
    expect((await send("/api/cockpit/trash/claude-skills%3Atdd-1767000000000/restore")).json().error).toContain("Remove it first");
    answered = () => { throw new TypeError("fetch failed"); };
    expect((await send(`${find}/look`)).statusCode).toBe(502);
  } finally {
    await rig.built.orchestrator.shutdown();
    await rig.close();
  }
});
