import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { readPowers } from "../src/modules/cockpit-manage.js";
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

const dirs: string[] = [];
const folder = () => { const dir = mkdtempSync(join(tmpdir(), "cockpit-manage-")); dirs.push(dir); return dir; };
afterEach(() => { vi.unstubAllGlobals(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

it("keeps known actions, ids and words, and says null for a version it does not know", () => {
  expect(readPowers(answer)).toEqual(powers);
  for (const other of [null, "text", {}, { ...answer, schemaVersion: "2.0" }, { ...answer, trash: null }]) expect(readPowers(other)).toBeNull();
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
