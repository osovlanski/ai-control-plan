/**
 * M4 registry federation: Cockpit registry v1 snapshots cached as catalog
 * metadata, change rows, and availability semantics (last good snapshot,
 * stale past maxCacheAgeHours, no fallback, no token at rest).
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CONTROL_PLANE_API_VERSION, OBSERVABILITY_CAPABILITIES } from "@agent-plane/core";
import { loadConfig, type ResolvedConfig } from "../src/config.js";
import { openDb, type Db } from "../src/db/index.js";
import { atomicWriteCredential, credentialPath, readCredential } from "../src/auth/credential-file.js";
import { scheduleDailyJobs } from "../src/modules/jobs.js";
import {
  CockpitRegistryClient, RegistryFederation, RegistrySyncError, readRegistryToken, type RegistrySnapshotSource,
} from "../src/modules/registry-federation.js";
import { computeSnapshotDigest, REGISTRY_CONTRACT_DIR, type RegistryAsset, type RegistrySnapshot } from "../src/registry-contract.js";
import { buildServer, type BuiltServer } from "../src/server.js";

const valid = (): RegistrySnapshot =>
  JSON.parse(readFileSync(join(REGISTRY_CONTRACT_DIR, "fixtures/valid/snapshot.json"), "utf8")) as RegistrySnapshot;
const withAssets = (assets: RegistryAsset[]): RegistrySnapshot => ({ schemaVersion: "1.0", snapshotDigest: computeSnapshotDigest(assets), assets });
const bumpDigest = (asset: RegistryAsset): RegistryAsset => ({ ...asset, digest: `sha256:${"e".repeat(64)}` });

let dir: string;
let db: Db;
let clock: Date;
const cockpit = (over: Partial<ResolvedConfig["registry"]["cockpit"]> = {}) => ({
  enabled: true, baseUrl: "http://127.0.0.1:8787", tokenPath: join(dir, "token"), maxCacheAgeHours: 1, ...over,
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "registry-fed-"));
  db = openDb(join(dir, "t.db"));
  clock = new Date("2026-10-05T10:00:00.000Z");
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

class FakeSource implements RegistrySnapshotSource {
  next: RegistrySnapshot | RegistrySyncError = valid();
  async snapshot() {
    if (this.next instanceof Error) throw this.next;
    return this.next;
  }
}

describe("RegistryFederation", () => {
  it("is off by default and does nothing when disabled", async () => {
    const config = loadConfig({ AGENT_PLANE_HOME: dir });
    expect(config.registry.cockpit).toMatchObject({ enabled: false, maxCacheAgeHours: 48 });
    const source = new FakeSource();
    const spy = vi.spyOn(source, "snapshot");
    const fed = new RegistryFederation(db, config.registry.cockpit, source, () => clock);
    expect(await fed.sync()).toEqual({ ok: false, reason: "disabled" });
    expect(spy).not.toHaveBeenCalled();
    expect(fed.read()).toMatchObject({ enabled: false, snapshotDigest: null, assets: [], stale: true });
  });

  it("caches the snapshot; the first observation is a baseline with no change rows", async () => {
    const source = new FakeSource();
    const fed = new RegistryFederation(db, cockpit(), source, () => clock);
    expect(await fed.sync()).toEqual({ ok: true, snapshotDigest: valid().snapshotDigest, changes: 0 });
    const view = fed.read();
    expect(view).toMatchObject({ snapshotDigest: valid().snapshotDigest, schemaVersion: "1.0", observedAt: clock.toISOString(), stale: false });
    expect(view.assets).toEqual(valid().assets);
    expect(computeSnapshotDigest(view.assets)).toBe(view.snapshotDigest);
    expect(fed.recentChanges()).toEqual([]);
  });

  it.each([true, false])("keeps the last toggle (enabled=%s) across a restart at a frozen time", async (enabled) => {
    const source = new FakeSource();
    const snapshot = (on: boolean) => withAssets(valid().assets.map(a => ({ ...a, enabled: on })));
    const original = snapshot(enabled);
    const other = snapshot(!enabled);
    const fed = new RegistryFederation(db, cockpit(), source, () => clock);
    for (const next of [original, other, original]) {
      source.next = next;
      expect(await fed.sync()).toMatchObject({ ok: true, changes: 0 });
    }

    db.close();
    db = openDb(join(dir, "t.db"));
    const reopened = new RegistryFederation(db, cockpit(), source, () => clock);
    const view = reopened.read();
    expect(view.snapshotDigest).toBe(original.snapshotDigest);
    expect(view.assets).toEqual(original.assets);
    expect(view.observedAt).toBe(clock.toISOString());
    expect(reopened.recentChanges()).toEqual([]);

    // An unchanged pre-launch check must keep the preview's observation time.
    clock = new Date(clock.getTime() + 1000);
    expect(await reopened.refreshInstalled(original.snapshotDigest)).toBe(true);
    expect(reopened.read().observedAt).toBe(view.observedAt);
    source.next = new RegistrySyncError("unreachable");
    expect(await reopened.refreshInstalled(original.snapshotDigest)).toBe(false);
    expect(reopened.read()).toEqual(view);
  });

  it("preserves the pre-068 cache order until the next successful observation", async () => {
    const legacy = new Database(":memory:");
    try {
      const migration = (name: string) => readFileSync(join(import.meta.dirname, "../src/db/migrations", name), "utf8");
      legacy.exec(migration("032_registry_federation.sql"));
      const insert = legacy.prepare(`INSERT INTO registry_snapshots
        (source, snapshot_digest, schema_version, asset_count, first_seen_at, observed_at)
        VALUES ('cockpit', ?, '1.0', 0, ?, ?)`);
      const now = clock.toISOString();
      const earlier = new Date(clock.getTime() - 1000).toISOString();
      insert.run("first", earlier, now);
      insert.run("latest", now, now);
      insert.run("older", earlier, earlier);
      legacy.exec(migration("068_registry_observation_order.sql"));
      const source = new FakeSource();
      const fed = new RegistryFederation(legacy, cockpit(), source, () => clock);
      expect(fed.read().snapshotDigest).toBe("latest");
      source.next = new RegistrySyncError("unreachable");
      expect(await fed.sync()).toMatchObject({ ok: false });
      expect(fed.read().snapshotDigest).toBe("latest");
      source.next = valid();
      await fed.sync();
      expect(fed.read().snapshotDigest).toBe(valid().snapshotDigest);
    } finally {
      legacy.close();
    }
  });

  it("refreshes membership when an older digest returns and the wall clock moves back", async () => {
    const source = new FakeSource();
    const fed = new RegistryFederation(db, cockpit(), source, () => clock);
    const empty = withAssets([]);
    source.next = empty;
    await fed.sync();
    source.next = valid();
    expect(await fed.refreshInstalled(empty.snapshotDigest)).toBe(true);
    clock = new Date(clock.getTime() - 1000);
    source.next = empty;
    expect(await fed.refreshInstalled(valid().snapshotDigest)).toBe(true);
    expect(fed.read()).toMatchObject({ snapshotDigest: empty.snapshotDigest, assets: [], observedAt: clock.toISOString() });
    expect(await fed.sync()).toMatchObject({ ok: true, changes: 0 });
  });

  it("records added, removed and digest_changed rows, and nothing for an unchanged resync", async () => {
    const source = new FakeSource();
    const fed = new RegistryFederation(db, cockpit(), source, () => clock);
    await fed.sync();
    const [agent, skill, mcp] = valid().assets;
    const added: RegistryAsset = { ...agent!, id: "claude-skills:throwaway", kind: "skill", nativeKind: "claude-skills", name: "throwaway" };
    source.next = withAssets([agent!, bumpDigest(skill!), added].sort((a, b) => (a.id < b.id ? -1 : 1)));
    const result = await fed.sync();
    expect(result).toMatchObject({ ok: true, changes: 3 });
    const changes = fed.recentChanges() as Array<{ asset_id: string; change: string; old_digest: string | null; new_digest: string | null; source: string }>;
    expect(changes.map((c) => [c.asset_id, c.change]).sort()).toEqual([
      ["claude-skills:example-skill", "digest_changed"],
      ["claude-skills:throwaway", "added"],
      [mcp!.id, "removed"],
    ]);
    expect(changes.every((c) => c.source === "cockpit-registry")).toBe(true);
    expect(await fed.sync()).toMatchObject({ ok: true, changes: 0 });
  });

  it("serves a re-tag that keeps the digest, and heals metadata an older plane froze at first sight", async () => {
    const source = new FakeSource();
    const fed = new RegistryFederation(db, cockpit(), source, () => clock);
    await fed.sync();
    const [agent, skill, mcp] = valid().assets;
    const retagged: RegistryAsset = { ...skill!, tags: [...skill!.tags, "retagged"].sort() };
    expect(retagged.digest).toBe(skill!.digest);
    source.next = withAssets([agent!, retagged, mcp!]);
    // A re-tag moves the snapshot digest, not the asset digest, so it is no digest_changed row.
    expect(await fed.sync()).toMatchObject({ ok: true, changes: 0 });
    const view = fed.read();
    expect(view.snapshotDigest).toBe(source.next.snapshotDigest);
    expect(view.assets.find((a) => a.id === skill!.id)!.tags).toEqual(retagged.tags);
    expect(computeSnapshotDigest(view.assets)).toBe(view.snapshotDigest);
    expect(fed.recentChanges()).toEqual([]);
    // One row per (id, digest): the revision is the digest, its metadata is the newest observed.
    const rows = db.prepare("SELECT first_seen_at FROM registry_assets WHERE asset_id = ?").all(skill!.id) as Array<{ first_seen_at: string }>;
    expect(rows).toEqual([{ first_seen_at: clock.toISOString() }]);

    // Back to the original tags, and an unchanged resync leaves the row as it is.
    source.next = valid();
    await fed.sync();
    expect(fed.read().assets).toEqual(valid().assets);
    expect(await fed.sync()).toMatchObject({ ok: true, changes: 0 });
    expect(fed.read().assets).toEqual(valid().assets);

    // A database written before this fix holds the stale tags under the current snapshot digest;
    // the next sync of the same snapshot repairs it.
    db.prepare("UPDATE registry_assets SET metadata = ? WHERE asset_id = ?").run(JSON.stringify({ ...skill!, tags: ["stale"] }), skill!.id);
    expect(fed.read().assets.find((a) => a.id === skill!.id)!.tags).toEqual(["stale"]);
    await fed.sync();
    expect(fed.read().assets).toEqual(valid().assets);
  });

  it("keeps the last good snapshot on failure and turns stale past maxCacheAgeHours", async () => {
    const source = new FakeSource();
    const warn = vi.fn();
    const fed = new RegistryFederation(db, cockpit({ maxCacheAgeHours: 1 }), source, () => clock, { warn });
    await fed.sync();
    for (const reason of ["unreachable", "unauthenticated", "unsupported_version", "invalid_response"] as const) {
      source.next = new RegistrySyncError(reason);
      clock = new Date(clock.getTime() + 20 * 60_000);
      expect(await fed.sync()).toEqual({ ok: false, reason });
      expect(fed.read()).toMatchObject({ snapshotDigest: valid().snapshotDigest, lastFailure: reason });
      expect(fed.read().assets).toHaveLength(valid().assets.length);
    }
    // 80 minutes after the last success, past the 1h limit.
    expect(fed.read().stale).toBe(true);
    expect(warn).toHaveBeenLastCalledWith({ source: "cockpit", reason: "invalid_response", stale: true }, expect.any(String));
    source.next = valid();
    await fed.sync();
    expect(fed.read()).toMatchObject({ stale: false, lastFailure: null });
  });

  it("runs from the daily job", async () => {
    vi.useFakeTimers();
    try {
      const sync = vi.fn(async () => ({ ok: false as const, reason: "disabled" as const }));
      const registry = { syncChangedAll: vi.fn(async () => ({ synced: 0, failed: [] })) };
      const stop = scheduleDailyJobs(7, registry as never, { archive: vi.fn() } as never, undefined, undefined, { sync });
      await vi.advanceTimersByTimeAsync(25 * 3_600_000);
      stop();
      expect(sync).toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });
});

describe("CockpitRegistryClient", () => {
  const TOKEN_VALUE = randomBytes(32).toString("base64url");
  const writeToken = (mode = 0o600) => {
    writeFileSync(join(dir, "token"), `${TOKEN_VALUE}\n`, { mode });
    chmodSync(join(dir, "token"), mode);
  };
  const respond = (body: unknown, init: { status?: number; version?: string } = {}) =>
    vi.fn(async () => new Response(JSON.stringify(body), {
      status: init.status ?? 200,
      headers: { "content-type": "application/json", "x-cockpit-registry-version": init.version ?? "1.0" },
    }));

  it("sends the bearer token and accepts a valid v1 snapshot", async () => {
    writeToken();
    const fetcher = respond(valid());
    const client = new CockpitRegistryClient("http://127.0.0.1:8787", join(dir, "token"), fetcher as unknown as typeof fetch);
    expect(await client.snapshot()).toEqual(valid());
    const [url, init] = fetcher.mock.calls[0] as unknown as [URL, RequestInit];
    expect(String(url)).toBe("http://127.0.0.1:8787/api/v1/registry/assets");
    expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${TOKEN_VALUE}`);
  });

  it("classifies every failure and rejects unknown majors and invalid bodies", async () => {
    writeToken();
    const path = join(dir, "token");
    const run = (fetcher: unknown) => new CockpitRegistryClient("http://127.0.0.1:8787", path, fetcher as typeof fetch).snapshot();
    const reason = async (p: Promise<unknown>) => { try { await p; return "resolved"; } catch (e) { return (e as RegistrySyncError).reason; } };

    expect(await reason(run(respond({ error: { code: "unauthenticated", message: "x" } }, { status: 401 })))).toBe("unauthenticated");
    expect(await reason(run(vi.fn(async () => { throw new TypeError("fetch failed"); })))).toBe("unreachable");
    expect(await reason(run(respond({ ...valid(), schemaVersion: "2.0" }, { version: "2.0" })))).toBe("unsupported_version");
    for (const file of ["missing-digest", "mcp-secret-value", "mcp-inline-secret-arg", "unordered-assets", "stale-snapshot-digest"]) {
      const body = JSON.parse(readFileSync(join(REGISTRY_CONTRACT_DIR, `fixtures/invalid/${file}.json`), "utf8"));
      expect(await reason(run(respond(body))), file).toBe("invalid_response");
    }
    expect(await reason(run(respond(valid(), { version: "1.3" })))).toBe("invalid_response");
    expect(await reason(run(respond({}, { status: 500 })))).toBe("http_error");
  });

  it("stops reading an oversized body at the cap instead of buffering it", async () => {
    writeToken();
    const path = join(dir, "token");
    let pulled = 0;
    let cancelled = false;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) { pulled += 1024; controller.enqueue(new Uint8Array(1024).fill(0x20)); },
      cancel() { cancelled = true; },
    });
    const streaming = vi.fn(async () => new Response(endless, { headers: { "x-cockpit-registry-version": "1.0" } }));
    const client = new CockpitRegistryClient("http://127.0.0.1:8787", path, streaming as unknown as typeof fetch, 10_000, 64 * 1024);
    await expect(client.snapshot()).rejects.toMatchObject({ reason: "payload_too_large" });
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThanOrEqual(64 * 1024 + 2 * 1024);

    let read = false;
    const declared = vi.fn(async () => new Response(new ReadableStream({ pull() { read = true; } }, { highWaterMark: 0 }), {
      headers: { "content-length": String(64 * 1024 + 1), "x-cockpit-registry-version": "1.0" },
    }));
    const declaredClient = new CockpitRegistryClient("http://127.0.0.1:8787", path, declared as unknown as typeof fetch, 10_000, 64 * 1024);
    await expect(declaredClient.snapshot()).rejects.toMatchObject({ reason: "payload_too_large" });
    expect(read).toBe(false);

    const atCap = new CockpitRegistryClient("http://127.0.0.1:8787", path, respond(valid()) as unknown as typeof fetch, 10_000, JSON.stringify(valid()).length);
    expect(await atCap.snapshot()).toEqual(valid());
  });

  it("refuses a token path that is a FIFO or a directory without blocking", () => {
    writeToken();
    expect(() => readRegistryToken(join(dir, "token", "below-a-file"))).toThrow(/token_file_missing/);
    mkdirSync(join(dir, "tokdir"));
    expect(() => readRegistryToken(join(dir, "tokdir"))).toThrow(/token_file_unsafe/);
    execFileSync("mkfifo", ["-m", "600", join(dir, "fifo")]);
    expect(() => readRegistryToken(join(dir, "fifo"))).toThrow(/token_file_unsafe/);
  });

  it("refuses a missing, symlinked or group-readable token file", () => {
    expect(() => readRegistryToken(join(dir, "token"))).toThrow(/token_file_missing/);
    writeToken(0o640);
    expect(() => readRegistryToken(join(dir, "token"))).toThrow(/token_file_unsafe/);
    writeToken(0o600);
    symlinkSync(join(dir, "token"), join(dir, "link"));
    expect(() => readRegistryToken(join(dir, "link"))).toThrow(/token_file_unsafe/);
    expect(readRegistryToken(join(dir, "token"))).toBe(TOKEN_VALUE);
  });

  it("never writes the token or an MCP secret value to the database", async () => {
    writeToken();
    const fed = new RegistryFederation(db, cockpit(), new CockpitRegistryClient("http://127.0.0.1:8787", join(dir, "token"), respond(valid()) as unknown as typeof fetch), () => clock);
    await fed.sync();
    const failing = new RegistryFederation(db, cockpit(), new CockpitRegistryClient("http://127.0.0.1:8787", join(dir, "token"), respond({}, { status: 401 }) as unknown as typeof fetch), () => clock);
    await failing.sync();
    db.close();
    const raw = readFileSync(join(dir, "t.db"));
    expect(raw.includes(TOKEN_VALUE)).toBe(false);
    db = openDb(join(dir, "t.db"));
  });
});

describe("registry config", () => {
  it("rejects a non-loopback baseUrl and a relative tokenPath when enabled", () => {
    const configFile = join(loadConfig({ AGENT_PLANE_HOME: dir }).dir, "config.yaml");
    writeFileSync(configFile, "registry:\n  cockpit:\n    enabled: true\n    baseUrl: http://example.invalid:8787\n    tokenPath: /tmp/x\n");
    expect(() => loadConfig({ AGENT_PLANE_HOME: dir })).toThrow(/http loopback origin/);
    // WHATWG URL parsing normalises 127.1, 0x7f.0.0.1 and 2130706433 to 127.0.0.1, so those stay
    // loopback; everything that resolves elsewhere, or only looks like loopback, is refused.
    const rejected = ["http://0.0.0.0:8787", "http://10.0.0.1:8787", "http://127.0.0.1.nip.io:8787",
      "http://localhost.example:8787", "http://127.0.0.1@example.invalid:8787", "https://127.0.0.1:8787",
      "http://[::ffff:7f00:1]:8787", "http://[::]:8787"];
    for (const baseUrl of rejected) {
      writeFileSync(configFile, `registry:\n  cockpit:\n    enabled: true\n    baseUrl: "${baseUrl}"\n    tokenPath: /tmp/x\n`);
      expect(() => loadConfig({ AGENT_PLANE_HOME: dir }), baseUrl).toThrow(/http loopback origin/);
    }
    for (const baseUrl of ["http://127.1:8787", "http://0x7f.0.0.1:8787", "http://2130706433:8787", "http://[::1]:8787", "http://localhost:8787"]) {
      writeFileSync(configFile, `registry:\n  cockpit:\n    enabled: true\n    baseUrl: "${baseUrl}"\n    tokenPath: /tmp/x\n`);
      expect(() => loadConfig({ AGENT_PLANE_HOME: dir }), baseUrl).not.toThrow();
    }
    writeFileSync(configFile, "registry:\n  cockpit:\n    enabled: true\n    tokenPath: relative/token\n");
    expect(() => loadConfig({ AGENT_PLANE_HOME: dir })).toThrow(/tokenPath must be an absolute path/);
  });
});

describe("GET /api/registry/assets", () => {
  let home: string;
  let built: BuiltServer;
  let hdb: Db;
  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), "registry-api-"));
    const config = loadConfig({ AGENT_PLANE_HOME: home });
    config.registry.cockpit = cockpit();
    hdb = openDb(config.dbPath);
    const source = new FakeSource();
    built = buildServer({ config, db: hdb, registryFederation: new RegistryFederation(hdb, config.registry.cockpit, source, () => clock) });
    await built.registryFederation.sync();
  });
  afterEach(async () => {
    await built.app.close();
    hdb.close();
    rmSync(home, { recursive: true, force: true });
  });

  const secretWith = (dirPath: string, capabilities: string[]) => {
    const file = readCredential(credentialPath(dirPath));
    const next = { kid: `k_${randomBytes(4).toString("hex")}`, secret: randomBytes(32).toString("base64url"), capabilities, createdAt: new Date().toISOString(), notAfter: null };
    file.secrets.push(next);
    atomicWriteCredential(credentialPath(dirPath), file);
    return next.secret;
  };

  it("serves the cached snapshot under registry.read and advertises 2.5", async () => {
    const cfgDir = loadConfig({ AGENT_PLANE_HOME: home }).dir;
    expect(CONTROL_PLANE_API_VERSION).toBe("2.78");
    expect(OBSERVABILITY_CAPABILITIES).toContain("registry.read");
    const ok = await built.app.inject({ method: "GET", url: "/api/registry/assets", headers: { authorization: `Bearer ${secretWith(cfgDir, ["registry.read"])}` } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ snapshotDigest: valid().snapshotDigest, stale: false, observedAt: clock.toISOString(), enabled: true });
    expect(ok.json().assets).toHaveLength(3);
    const pre24 = await built.app.inject({ method: "GET", url: "/api/registry/assets", headers: { authorization: `Bearer ${secretWith(cfgDir, ["tasks.read", "models.read"])}` } });
    expect(pre24.statusCode).toBe(403);
    expect((await built.app.inject({ method: "GET", url: "/api/registry/assets" })).statusCode).toBe(401);
    const changes = await built.app.inject({ method: "GET", url: "/api/registry/changes", headers: { authorization: `Bearer ${secretWith(cfgDir, ["registry.read"])}` } });
    expect(changes.json()).toEqual({ changes: [] });
  });
  it("guards app reads and writes with separate capabilities", async () => {
    const cfgDir = loadConfig({ AGENT_PLANE_HOME: home }).dir;
    const reader = { authorization: `Bearer ${secretWith(cfgDir, ["registry.read"])}` };
    const withoutRead = { authorization: `Bearer ${secretWith(cfgDir, ["tasks.read"])}` };
    const writer = { authorization: `Bearer ${secretWith(cfgDir, ["commands.write"])}` };
    const list = "/api/installed-agents";
    expect((await built.app.inject({ url: list, headers: reader })).json()).toEqual([]);
    const denied = await built.app.inject({ url: list, headers: withoutRead });
    expect(denied.statusCode).toBe(403);
    expect(denied.json()).toEqual({ error: "registry.read required" });
    expect((await built.app.inject({ method: "POST", url: list + "/diy/disable", headers: reader })).statusCode).toBe(403);
    expect((await built.app.inject({ method: "POST", url: list + "/diy/disable", headers: writer })).statusCode).toBe(404);
    for (const action of ["install", "approve"]) {
      expect((await built.app.inject({ method: "POST", url: `${list}/diy/${action}`, headers: reader, payload: {} })).statusCode).toBe(403);
      expect((await built.app.inject({ method: "POST", url: `${list}/diy/${action}`, headers: writer, payload: {} })).statusCode).toBe(400);
    }
    expect((await built.app.inject({ url: `${list}/available`, headers: withoutRead })).statusCode).toBe(403);
  });

});
