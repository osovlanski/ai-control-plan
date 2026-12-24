import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { credentialPath, readCredential } from "../src/auth/credential-file.js";
import { acceptsGzip } from "../src/compress-reply.js";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db/index.js";
import { buildServer } from "../src/server.js";
import { ownerSession, sameOrigin, startRemoteRig, viaProxy, type RemoteRig } from "./helpers/remote-rig.js";

vi.setConfig({ testTimeout: 30_000 });
const cleanup: Array<() => Promise<unknown> | void> = [];
afterEach(async () => { for (const f of cleanup.splice(0).reverse()) await f(); });

const plane = () => {
  const home = mkdtempSync(join(tmpdir(), "agent-plane-gzip-"));
  const config = loadConfig({ AGENT_PLANE_HOME: home });
  const db = openDb(config.dbPath);
  const built = buildServer({ config, db });
  built.registry.init();
  cleanup.push(() => rmSync(home, { recursive: true, force: true }), () => { db.close(); }, () => built.app.close());
  const authorization = `Bearer ${readCredential(credentialPath(config.dir)).secrets[0]!.secret}`;
  const list = (encoding?: string) => built.app.inject({ method: "GET", url: "/api/tasks", headers: { authorization, ...(encoding ? { "accept-encoding": encoding } : {}) } });
  const add = (n: number) => { for (let i = 0; i < n; i += 1) built.tasks.create({ goal: `סכם את הקובץ ${i}`, profile: "auto", constraints: [] }); };
  return { list, add };
};

describe("GET /api/tasks compression", () => {
  it("gzips a long list for a caller that accepts it, with the same rows", async () => {
    const { list, add } = plane();
    add(100);
    const plain = await list();
    const packed = await list("gzip, deflate, br");
    expect(plain.headers["content-encoding"]).toBeUndefined();
    expect(packed.headers).toMatchObject({ "content-encoding": "gzip", vary: "Accept-Encoding" });
    expect(JSON.parse(gunzipSync(packed.rawPayload).toString("utf8"))).toEqual(plain.json());
    expect(packed.rawPayload.length * 5).toBeLessThan(plain.rawPayload.length);
  });

  it("leaves a short list as it is", async () => {
    const res = await plane().list("gzip");
    expect(res.headers["content-encoding"]).toBeUndefined();
    expect(res.json()).toEqual([]);
  });

  it("answers the private Web link compressed too, and keeps its headers", async () => {
    const rig: RemoteRig = await startRemoteRig();
    cleanup.push(() => rig.close());
    for (let i = 0; i < 20; i += 1) rig.built.tasks.create({ goal: `mission ${i}`, profile: "auto", constraints: [] });
    const { cookie } = await ownerSession(rig);
    const res = await viaProxy(rig, "GET", "/api/tasks", { ...sameOrigin(cookie), "accept-encoding": "gzip" });
    expect(res.status).toBe(200);
    expect(res.headers).toMatchObject({ "content-encoding": "gzip", "cache-control": "no-store" });
    expect(String(res.headers.vary)).toContain("Accept-Encoding");
  });
});

describe("acceptsGzip", () => {
  it("reads the header the way a browser sends it, and honours q=0", () => {
    expect(["gzip", "br, GZIP;q=0.5", "deflate, gzip, br"].map(acceptsGzip)).toEqual([true, true, true]);
    expect([undefined, "", "br", "gzip;q=0", "gzip; q=0.0", "x-gzip-not"].map(acceptsGzip)).toEqual([false, false, false, false, false, false]);
  });
});
