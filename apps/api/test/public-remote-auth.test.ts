import { spawn } from "node:child_process";
import { once } from "node:events";
import type * as NodeFs from "node:fs";
import { chmodSync, chownSync, existsSync, lstatSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db/index.js";
import { readAdmission, recordAdmission } from "../src/db/workspace-admission.js";
import {
  CANONICAL_HOST, cookieOf, oidcLogin, ownerSession, sameOrigin, startRemoteRig, viaProxy,
  type Answer, type RemoteRig,
} from "./helpers/remote-rig.js";

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof NodeFs>();
  return { ...fs, chownSync: vi.fn(fs.chownSync) };
});

const API = "api.example.invalid";
const WEB = "https://app.example.invalid";
const safeHeaders = ["Host", API, "X-Forwarded-Host", API, "X-Forwarded-Proto", "https", "X-Forwarded-For", "192.0.2.2"];

function viaUnix(socketPath: string, method: string, path: string, headers: string[] = []): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const framing = method === "POST" ? ["Content-Length", "0"] : [];
    const req = request({ socketPath, method, path, headers: [...safeHeaders, ...framing, ...headers], agent: false }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

describe.skipIf(process.platform !== "linux")("public remote auth over a real Unix socket", () => {
  let rig: RemoteRig | undefined;
  afterEach(async () => { vi.restoreAllMocks(); await rig?.close(); rig = undefined; });

  it("binds with restricted permissions, preserves the private/local listeners and refuses unreviewed traffic", async () => {
    rig = await startRemoteRig({ publicRemote: true });
    const { socketPath, groupId } = rig.config.api.publicRemote!.transport;
    expect(existsSync(socketPath)).toBe(false);
    await Promise.all([rig.built.app.listenPublicRemote!(), rig.built.app.listenPublicRemote!()]);

    const socket = lstatSync(socketPath);
    expect(socket.isSocket()).toBe(true);
    expect(socket.mode & 0o7777).toBe(0o660);
    expect(socket.uid).toBe(process.getuid!());
    expect(socket.gid).toBe(groupId);

    const fromWeb = ["Origin", WEB];
    expect((await viaUnix(socketPath, "GET", "/api/auth/session", fromWeb)).status).toBe(401);
    for (const headers of [
      ["Authorization", "Bearer FAKE-local-bearer-not-real"],
      ["Forwarded", "for=192.0.2.2"], ["X-Forwarded-Port", "443"],
      ["Tailscale-User-Login", "FAKE-tailnet-not-real"], ["X-Remote-User", "FAKE-user-not-real"],
      ["X-Forwarded-For", "192.0.2.3"], ["Origin", WEB, "Origin", WEB],
    ]) {
      expect((await viaUnix(socketPath, "GET", "/api/auth/login", headers)).status).toBe(403);
    }
    expect((await viaUnix(socketPath, "GET", "/api/tasks", fromWeb)).status).toBe(401);
    for (const path of ["/", "/api/auth/bootstrap", "/%61pi/auth/login", "/api/auth/login?next=ignored", "/api/auth/callback?state=1&state=2&code=3"]) {
      expect((await viaUnix(socketPath, "GET", path)).status).toBe(404);
    }
    expect((await viaUnix(socketPath, "OPTIONS", "/api/tasks", [...fromWeb, "Access-Control-Request-Method", "HEAD"])).status).toBe(404);
    const preflight = await viaUnix(socketPath, "OPTIONS", "/api/workspace", [...fromWeb, "Access-Control-Request-Method", "GET"]);
    expect(preflight.status).toBe(204);
    expect(preflight.headers["access-control-allow-origin"]).toBe(WEB);
    expect((await viaProxy(rig, "GET", "/api/auth/login")).status).toBe(303);
    const tcp = await fetch(`http://127.0.0.1:${rig.remotePort}/api/auth/login`, {
      headers: { host: API, "x-forwarded-host": API, "x-forwarded-proto": "https", "x-forwarded-for": "192.0.2.2" },
    });
    expect(tcp.status).toBe(403);
    const local = `http://127.0.0.1:${rig.localPort}`;
    expect((await fetch(`${local}/api/auth/login`)).status).toBe(404);
    expect((await fetch(`${local}/api/workspace`, { headers: rig.bearer() })).status).toBe(200);
    await rig.built.app.close();
    expect(existsSync(socketPath)).toBe(false);
  }, 30_000);

  it("starts at 0600 with an inherited umask of 000, fails closed on chown and retries", async () => {
    rig = await startRemoteRig({ publicRemote: true });
    const { socketPath } = rig.config.api.publicRemote!.transport;
    const router = vi.spyOn(rig.built.app, "routing");
    const ownership = vi.mocked(chownSync);
    const savedMask = process.umask(0);
    try {
      ownership.mockImplementationOnce((stage) => {
        expect(lstatSync(stage).mode & 0o7777).toBe(0o600);
        expect(process.umask()).toBe(0);
        expect(existsSync(socketPath)).toBe(false);
        throw new Error("fixture chown failure");
      });
      await expect(rig.built.app.listenPublicRemote!()).rejects.toThrow("fixture chown failure");
      await expect(viaUnix(socketPath, "GET", "/api/auth/login")).rejects.toMatchObject({ code: "ENOENT" });
      expect(router).not.toHaveBeenCalled();
      expect(readdirSync(dirname(socketPath))).toEqual([]);
      const file = join(dirname(socketPath), "mask-probe");
      writeFileSync(file, "");
      expect(lstatSync(file).mode & 0o777).toBe(0o666);
      unlinkSync(file);
      await rig.built.app.listenPublicRemote!();
      expect(process.umask()).toBe(0);
      expect((await viaUnix(socketPath, "GET", "/api/auth/login")).status).toBe(303);
      await rig.built.app.close();
      expect(readdirSync(dirname(socketPath))).toEqual([]);
    } finally { process.umask(savedMask); }
  }, 30_000);

  it("does not leave a public listener behind when shutdown races startup", async () => {
    rig = await startRemoteRig({ publicRemote: true });
    const { socketPath } = rig.config.api.publicRemote!.transport;
    const start = rig.built.app.listenPublicRemote!();
    const finished = Promise.allSettled([start, rig.built.app.close()]);
    expect((await finished)[1]?.status).toBe("fulfilled");
    expect(readdirSync(dirname(socketPath))).toEqual([]);
    await expect(rig.built.app.listenPublicRemote!()).rejects.toThrow("closing");
    await expect(viaUnix(socketPath, "GET", "/api/auth/login")).rejects.toMatchObject({ code: "ENOENT" });
  }, 30_000);

  it("serves the real Plane entry point with a permissive inherited umask and removes its socket on SIGTERM", async () => {
    rig = await startRemoteRig({ publicRemote: true });
    await rig.built.app.close();
    // An entry that enforces workspace admission serves the remote listeners only once it is set up.
    const db = openDb(rig.config.dbPath);
    const base = { workspace: rig.config.workspace, actor: "operator", reason: "fixture" };
    recordAdmission(db, { ...base, operation: "initialize", action: "initialize", prior: "open", expected: null });
    recordAdmission(db, { ...base, operation: "reopen", action: "reopen", expected: readAdmission(db, rig.config.workspace) });
    db.close();
    const { socketPath } = rig.config.api.publicRemote!.transport;
    const require = createRequire(import.meta.url);
    const main = fileURLToPath(new URL("../src/index.ts", import.meta.url));
    const child = spawn("/bin/sh", ["-c", 'umask 000; exec "$@"', "plane-fixture", process.execPath, "--import", require.resolve("tsx"), main], {
      env: { PATH: process.env.PATH, NODE_ENV: "test", AGENT_PLANE_HOME: rig.home, AGENT_PLANE_PROVIDER_SCOPES: "off" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const exited = once(child, "close");
    let output = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk: Buffer) => { output += chunk.toString(); });
    try {
      await expect.poll(() => output, { timeout: 15_000 }).toContain("public remote listener ready");
      expect(lstatSync(socketPath).mode & 0o7777).toBe(0o660);
      expect((await viaUnix(socketPath, "GET", "/api/auth/login")).status).toBe(303);
      expect((await viaProxy(rig, "GET", "/api/auth/login")).status).toBe(303);
      const cli = await fetch(`http://127.0.0.1:${rig.localPort}/api/workspace`, { headers: rig.bearer() });
      expect(cli.status).toBe(200);
      child.kill("SIGTERM");
      expect(await exited).toEqual([0, null]);
      expect(readdirSync(dirname(socketPath))).toEqual([]);
    } finally {
      child.kill("SIGKILL");
      await exited;
    }
  }, 30_000);

  it("isolates callback transactions, sessions, CSRF and revocation between audiences", async () => {
    rig = await startRemoteRig({ publicRemote: true });
    await rig.built.app.listenPublicRemote!();
    const { socketPath } = rig.config.api.publicRemote!.transport;
    const start = await viaUnix(socketPath, "GET", "/api/auth/login");
    expect(start.status).toBe(303);
    const authorize = new URL(start.headers.location!);
    expect(authorize.searchParams.get("redirect_uri")).toBe(`https://${API}/api/auth/callback`);
    const back = new URL((await fetch(authorize, { redirect: "manual" })).headers.get("location")!);
    const callbackPath = back.pathname + back.search;
    const loginCookie = cookieOf(start.headers["set-cookie"], "__Host-acp_login")!;

    const privateStart = await viaProxy(rig, "GET", "/api/auth/login");
    const privateBack = new URL((await fetch(privateStart.headers.location!, { redirect: "manual" })).headers.get("location")!);
    expect(privateBack.hostname).toBe(CANONICAL_HOST);
    const privatePath = privateBack.pathname + privateBack.search;
    const privateLoginCookie = cookieOf(privateStart.headers["set-cookie"], "__Host-acp_login")!;
    expect((await viaUnix(socketPath, "GET", privatePath, ["Cookie", privateLoginCookie])).status).toBe(400);
    expect((await viaProxy(rig, "GET", privatePath, { cookie: privateLoginCookie })).status).toBe(303);
    expect((await viaProxy(rig, "GET", callbackPath, { cookie: loginCookie })).status).toBe(400);
    const callback = await viaUnix(socketPath, "GET", callbackPath, ["Cookie", loginCookie]);
    expect(callback.status).toBe(303);
    expect(callback.headers.location).toBe(`${WEB}/`);
    expect(String(callback.headers["set-cookie"])).toMatch(/HttpOnly; Secure; SameSite=Strict; Path=\//);
    const session = cookieOf(callback.headers["set-cookie"], "__Host-acp_remote_session")!;
    const privateSession = await ownerSession(rig);
    expect((await viaProxy(rig, "GET", "/api/auth/session", sameOrigin(session))).status).toBe(401);
    expect((await viaUnix(socketPath, "GET", "/api/auth/session", ["Origin", WEB, "Cookie", privateSession.cookie])).status).toBe(401);
    const publicSession = ["Origin", WEB, "Cookie", session];
    const me = await viaUnix(socketPath, "GET", "/api/auth/session", publicSession);
    expect(me.status).toBe(200);
    const { csrfToken, grants } = JSON.parse(me.body) as { csrfToken: string; grants: string[] };
    expect(grants).toEqual(["tasks.read"]);
    rig.config.repoAllowlist.push(rig.home);
    rig.config.mcp.repos.example = rig.home;
    rig.config.mcp.webOrigin = rig.canonicalOrigin;
    const workspace = await viaUnix(socketPath, "GET", "/api/workspace", publicSession);
    expect(workspace.status).toBe(200);
    expect(JSON.parse(workspace.body)).toEqual({ workspace: "personal", repoAllowlist: ["example"] });
    // task-status v1 (2.45): the private reads gain `status`; the public mission projection is an allowlist
    // and drops it from both the list and the detail.
    const published = rig.built.tasks.create({ goal: "FAKE status probe", repoPath: rig.home }).taskId;
    const privateDetail = await fetch(`http://127.0.0.1:${rig.localPort}/api/tasks/${published}`, { headers: rig.bearer() });
    expect(((await privateDetail.json()) as { status?: unknown }).status).toEqual({ text: "Queued", verb: "queued" });
    const publicList = JSON.parse((await viaUnix(socketPath, "GET", "/api/tasks", publicSession)).body) as Array<Record<string, unknown>>;
    const listed = publicList.find((row) => row.id === published);
    expect(Object.keys(listed!).sort()).toEqual(["createdAt", "id", "repository", "state", "updatedAt"]);
    const publicDetail = JSON.parse((await viaUnix(socketPath, "GET", `/api/tasks/${published}`, publicSession)).body) as Record<string, unknown>;
    expect(publicDetail.id).toBe(published);
    expect(publicDetail).not.toHaveProperty("status");
    expect((await viaUnix(socketPath, "POST", "/api/tasks", [...publicSession, "X-CSRF-Token", csrfToken])).status).toBe(404);
    // conversation-v1 (2.42) is not part of the public mission projection.
    expect((await viaUnix(socketPath, "GET", "/api/conversations", publicSession)).status).toBe(404);
    expect((await viaUnix(socketPath, "POST", "/api/auth/activity", [...publicSession, "X-CSRF-Token", privateSession.csrf])).status).toBe(403);
    expect((await viaUnix(socketPath, "POST", "/api/auth/activity", [...publicSession, "X-CSRF-Token", csrfToken])).status).toBe(200);
    const revoke = await fetch(`http://127.0.0.1:${rig.localPort}/api/auth/public-remote/revoke-all`, { method: "POST", headers: rig.bearer() });
    expect(revoke.status).toBe(200);
    expect(await revoke.json()).toEqual({ revoked: 1 });
    expect((await viaUnix(socketPath, "GET", "/api/auth/session", publicSession)).status).toBe(401);
    expect((await viaProxy(rig, "GET", "/api/auth/session", sameOrigin(privateSession.cookie))).status).toBe(200);
    expect((await oidcLogin(rig)).callback?.status).toBe(303);
  }, 30_000);

  it("refuses unsafe directories, occupied paths and incompatible configuration", async () => {
    rig = await startRemoteRig({ publicRemote: true });
    const { socketPath } = rig.config.api.publicRemote!.transport;
    chmodSync(dirname(socketPath), 0o770);
    await expect(rig.built.app.listenPublicRemote!()).rejects.toThrow("mode 0750");
    expect(existsSync(socketPath)).toBe(false);
    chmodSync(dirname(socketPath), 0o750);
    writeFileSync(socketPath, "occupied");
    await expect(rig.built.app.listenPublicRemote!()).rejects.toThrow("EADDRINUSE");
    expect(readFileSync(socketPath, "utf8")).toBe("occupied");
    unlinkSync(socketPath);
    await rig.built.app.listenPublicRemote!();

    const path = join(rig.config.dir, "config.yaml");
    const original = readFileSync(path, "utf8");
    for (const [content, message] of [
      [original.replace("publicRemote:", "publicRemote:\n    port: 8888"), "unknown key(s): port"],
      [original.replace("https://api.example.invalid", `https://${CANONICAL_HOST}:41234`), "hosts must differ"],
      [original.replace(/(publicRemote:[\s\S]*?)- tasks.read/, "$1- commands.write"), "not grantable remotely"],
      [original.replace("kind: trusted-unix-proxy", "kind: trusted-proxy"), "must be trusted-unix-proxy"],
    ] as const) {
      writeFileSync(path, content);
      expect(() => loadConfig({ AGENT_PLANE_HOME: rig!.home })).toThrow(message);
    }
  }, 30_000);
});
