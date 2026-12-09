import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, chownSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, type RequestListener, type Server } from "node:http";
import { createRequire } from "node:module";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cookieOf, ownerSession, sameOrigin, startRemoteRig, viaProxy, type Answer } from "../../api/test/helpers/remote-rig.js";
import { credentialPath } from "../../api/src/auth/credential-file.js";
import { connect } from "../../cli/src/client.js";
import { startPublicGateway, type PublicGatewayOptions } from "../src/public-gateway.js";

const API = "https://api.example.invalid";
const WEB = "https://app.example.invalid";
const HOST = new URL(API).host;
const IP = "192.0.2.31";
const INGRESS = ["Host", HOST, "X-Acp-Ingress-Client-Ip", IP];
const ORIGIN = ["Origin", WEB];
const LOGIN = "/api/auth/login";
const CALLBACK = "/api/auth/callback";
const SESSION = "/api/auth/session";
const WORKSPACE = "/api/workspace";
const fake = "FAKE-credential-not-real";

function viaGateway(socketPath: string, method: string, path: string, headers: string[] = [], ingress = INGRESS): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const framing = method === "POST" && !headers.some((field, i) => i % 2 === 0 && field.toLowerCase() === "content-length")
      ? ["Content-Length", "0"] : [];
    const req = request({ socketPath, method, path, headers: [...ingress, ...framing, ...headers], agent: false, setHost: false }, (res) => {
      let body = "";
      res.setEncoding("utf8").on("data", (chunk: string) => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body }));
      res.on("error", reject);
    });
    req.setTimeout(8000, () => req.destroy(new Error("fixture request timed out")));
    req.on("error", reject).end();
  });
}

function viaPlane(socketPath: string, method: string, path: string, headers: string[] = [], ip = IP) {
  return viaGateway(socketPath, method, path, headers, ["Host", HOST, "X-Forwarded-Host", HOST,
    "X-Forwarded-Proto", "https", "X-Forwarded-For", ip]);
}

const sessionId = (n: number) => `es_00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
const time = "2026-12-09T00:00:00.000Z";

function seedMissions(rig: Awaited<ReturnType<typeof startRemoteRig>>) {
  const { db, home, config, built } = rig;
  const repo = join(home, "repo");
  const privateRepo = join(home, "private-repo");
  config.repoAllowlist.push(repo, privateRepo);
  config.mcp.repos.example = repo;
  const { taskId } = built.tasks.create({ goal: `private transcript ${fake} ${repo}`, repoPath: repo });
  const hidden = built.tasks.create({ goal: fake, repoPath: privateRepo }).taskId;
  const childPath = built.tasks.create({ goal: fake, repoPath: join(repo, "nested") }).taskId;
  const withoutRepo = built.tasks.create({ goal: fake }).taskId;
  db.prepare(`INSERT INTO routing_decisions (task_id, chosen_assistant_id, explanation, at) VALUES (?, 'fake-claude', ?, ?)`)
    .run(taskId, JSON.stringify({ ruleFired: `prefer-same: ${fake}`, candidates: [{ internalConfig: repo }] }), time);
  db.prepare("INSERT INTO workspace_identities VALUES (1, 'test-workspace', ?)").run(time);
  db.prepare("INSERT INTO repository_identities VALUES (?, 'test-workspace', ?, NULL, ?)").run("visible", join(repo, ".git"), time);
  db.prepare("INSERT INTO repository_identities VALUES (?, 'test-workspace', ?, NULL, ?)").run("hidden", join(privateRepo, ".git"), time);
  for (const [n, task, requestTask, repository] of [
    [1, taskId, taskId, "visible"], [2, hidden, hidden, "hidden"],
    [3, taskId, hidden, "visible"], [4, taskId, taskId, "hidden"],
  ] as const) {
    const requestId = `request-${n}`;
    db.prepare(`INSERT INTO execution_requests
      (id, task_id, attempt, assistant_id, routing_decision_ref, request_fingerprint, fingerprint_algorithm, prompt_source,
       rendered_prompt_digest, policy, verification, origin, canonical_projection, created_at, target_kind, workspace_id, repository_id)
      VALUES (?, ?, 1, 'fake-claude', 'decision', 'fingerprint', 'algorithm', 'fresh', 'digest',
       '{}', '[]', '{"kind":"fresh"}', '{}', ?, 'repository', 'test-workspace', ?)`)
      .run(requestId, requestTask, time, repository);
    db.prepare(`INSERT INTO runs (id, task_id, assistant_id, provider_session_ref, state, started_at, ended_at, execution_request_id, session_state)
      VALUES (?, ?, 'fake-claude', ?, 'ENDED_OK', ?, ?, ?, 'COMPLETED')`)
      .run(sessionId(n), task, fake, time, time, requestId);
  }
  const id = "plan-one";
  const fingerprintAlgorithm = "sha256-canonical-verification-plan-v1";
  const plan = { schemaVersion: 1, planRevisionId: id, revision: 1, planFingerprint: "fingerprint",
    fingerprintAlgorithm, checks: [{ command: fake }], decisions: [] };
  db.prepare(`INSERT INTO verification_plan_revisions (id, session_id, execution_request_id, revision, plan_fingerprint,
    fingerprint_algorithm, plan, reason, created_at) VALUES (?, ?, 'request-1', 1, 'fingerprint', ?, ?, 'initial', ?)`)
    .run(id, sessionId(1), fingerprintAlgorithm, JSON.stringify(plan), time);
  db.prepare(`INSERT INTO verification_runs (id, session_id, execution_request_id, plan_revision_id,
    state, claim_token, claimed_at, evaluation, artifacts, created_at, updated_at)
    VALUES ('verification-one', ?, 'request-1', ?, 'completed', ?, ?, ?, ?, ?, ?)`)
    .run(sessionId(1), id, fake, time, JSON.stringify({ passed: true, checks: [{ transcript: fake }] }),
      JSON.stringify([{ path: privateRepo }]), time, time);
  return { taskId, hidden, childPath, withoutRepo, repo };
}

function rawRequest(socketPath: string, input: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    let output = "";
    socket.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
    socket.on("end", () => resolve(output));
    socket.setTimeout(8000, () => socket.destroy(new Error("fixture request timed out")));
    socket.on("error", reject).on("connect", () => socket.write(input));
  });
}

describe.skipIf(process.platform !== "linux")("Public Gateway over real Unix sockets", () => {
  let root: string;
  let opts: PublicGatewayOptions;
  let gateway: Awaited<ReturnType<typeof startPublicGateway>> | undefined;
  let rig: Awaited<ReturnType<typeof startRemoteRig>> | undefined;
  let upstream: Server | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "acp-2b-"));
    const ingressDir = join(root, "ingress");
    const upstreamDir = join(root, "upstream");
    for (const dir of [ingressDir, upstreamDir]) { mkdirSync(dir); chmodSync(dir, 0o750); }
    opts = {
      socketPath: join(ingressDir, "gateway.sock"), ingressGroupId: process.getgid!(),
      planeSocketPath: join(upstreamDir, "plane.sock"), planeUserId: process.getuid!(), planeGroupId: process.getgid!(),
      apiOrigin: API, webOrigin: WEB,
      oidcAuthorizationEndpoint: "https://issuer.example.invalid/authorize", oidcClientId: "FAKE-client-not-real",
    };
  });
  afterEach(async () => {
    await gateway?.close();
    gateway = undefined;
    if (upstream) {
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream!.close(() => resolve()));
      upstream = undefined;
    }
    await rig?.close();
    rig = undefined;
    rmSync(root, { recursive: true, force: true });
  });

  async function listener(handler: RequestListener) {
    upstream = createServer(handler);
    await new Promise<void>((resolve, reject) => upstream!.once("error", reject).listen(opts.planeSocketPath, resolve));
    chmodSync(opts.planeSocketPath, 0o660);
    gateway = await startPublicGateway(opts);
  }
  const drive = (method: string, path: string, headers?: string[]) => viaGateway(opts.socketPath, method, path, headers);

  async function startReads(grants: string[], limits?: Record<string, number>) {
    rig = await startRemoteRig({ publicRemote: true, publicGrants: grants, publicLimits: limits });
    await rig.built.app.listenPublicRemote!();
    const transport = rig.config.api.publicRemote!.transport;
    opts = { ...opts, planeSocketPath: transport.socketPath, planeGroupId: transport.groupId,
      oidcAuthorizationEndpoint: `${rig.issuer.issuer}/authorize`, oidcClientId: rig.issuer.clientId };
    gateway = await startPublicGateway(opts);
    return rig;
  }

  async function browserCookie() {
    const login = await drive("GET", LOGIN);
    expect(login.status).toBe(303);
    const idp = await fetch(login.headers.location!, { redirect: "manual" });
    const redirect = new URL(idp.headers.get("location")!);
    const result = await drive("GET", redirect.pathname + redirect.search,
      ["Cookie", cookieOf(login.headers["set-cookie"], "__Host-acp_login")!]);
    expect(result.status).toBe(303);
    return cookieOf(result.headers["set-cookie"], "__Host-acp_remote_session")!;
  }

  it("projects the four reads and enforces workspace, repository and session membership on both sockets", async () => {
    const plane = await startReads(["tasks.read", "routing.read", "verification.read"]);
    const { taskId, hidden, childPath, withoutRepo, repo } = seedMissions(plane);
    const task = `/api/tasks/${taskId}`;
    const verification = `/api/sessions/${sessionId(1)}/verification`;
    const paths = ["/api/tasks", task, `${task}/routing`, verification];
    const cookie = await browserCookie();
    const signedIn = [...ORIGIN, "Cookie", cookie];
    const direct = (method: string, path: string, headers?: string[]) => viaPlane(opts.planeSocketPath, method, path, headers);

    const row = plane.built.tasks.get(taskId)!;
    const summary = { id: taskId, repository: "example", state: "CREATED", createdAt: row.created_at, updatedAt: row.updated_at };
    const bodies = [[summary], { ...summary, verificationSessionId: sessionId(1) },
      { taskId, decision: { at: time, selected: true, rule: "prefer-same" } },
      { sessionId: sessionId(1), taskId, result: { state: "completed", passed: true } }];
    const tailnet = await ownerSession(plane);
    for (const send of [drive, direct]) {
      for (const [i, path] of paths.entries()) {
        const response = await send("GET", path, signedIn);
        expect(response.status, path).toBe(200);
        expect(JSON.parse(response.body)).toEqual(bodies[i]);
        expect(response.body).not.toContain(fake);
        expect(response.body).not.toContain(plane.home);
        expect(response.headers["cache-control"]).toBe("no-store");
        expect((await send("GET", path, ORIGIN)).status).toBe(401);
        expect((await send("GET", path, [...ORIGIN, "Cookie", tailnet.cookie])).status).toBe(401);
        expect((await send("HEAD", path, signedIn)).status).toBe(404);
        expect((await send("POST", path, signedIn)).status).toBe(404);
        expect((await send("GET", `${path}?parentTaskId=${hidden}`, signedIn)).status).toBe(send === drive ? 400 : 404);
        const preflight = await send("OPTIONS", path, [...ORIGIN, "Access-Control-Request-Method", "GET"]);
        expect(preflight.status).toBe(204);
        expect(preflight.headers["access-control-allow-methods"]).toBe("GET");
        expect(preflight.headers["access-control-allow-headers"]).toBeUndefined();
        expect((await send("OPTIONS", path, [...ORIGIN, "Access-Control-Request-Method", "POST"])).status).toBe(404);
        expect((await send("OPTIONS", path, [...ORIGIN, "Access-Control-Request-Method", "GET",
          "Access-Control-Request-Headers", "Last-Event-Id"])).status).toBe(send === drive ? 403 : 404);
      }
      for (const id of [hidden, childPath, withoutRepo, "AG-absent"]) {
        expect((await send("GET", `/api/tasks/${id}`, signedIn)).status).toBe(404);
        expect((await send("GET", `/api/tasks/${id}/routing`, signedIn)).status).toBe(404);
      }
      for (const n of [2, 3, 4, 5]) {
        expect((await send("GET", `/api/sessions/${sessionId(n)}/verification`, signedIn)).status).toBe(404);
      }
      for (const path of [`${task}/events`, `${task}/events/stream`, `${task}/files/progress.md`, `${task}/context`,
        `${task}/sessions`, `${task}/provenance`, `${task}/estimate`, "/api/meta", "/api/assistants",
        "/%61pi/tasks", `${task}/`, `${task}%2frouting`, `/api/tasks/%41G-${taskId.slice(3)}`]) {
        expect((await send("GET", path, signedIn)).status, path).toBe(404);
      }
      for (const action of ["route", "start", "cancel", "input"]) {
        expect((await send("POST", `${task}/${action}`, signedIn)).status).toBe(404);
      }
    }
    const authorization = ["Authorization", plane.bearer().authorization!];
    expect((await drive("GET", task, [...ORIGIN, ...authorization])).status).toBe(401);
    expect((await direct("GET", task, [...ORIGIN, ...authorization])).status).toBe(403);
    expect((await direct("GET", task, [...ORIGIN, "Cookie", `__Host-acp_session=${fake}`])).status).toBe(404);
    expect((await viaProxy(plane, "GET", task, sameOrigin(cookie))).status).toBe(401);
    const privateRead = await viaProxy(plane, "GET", task, sameOrigin(tailnet.cookie));
    expect(privateRead.status).toBe(200);
    expect(JSON.parse(privateRead.body)).toMatchObject({ id: taskId, repo_path: repo, runs: expect.arrayContaining([expect.objectContaining({ provider_session_ref: fake })]) });
    expect(JSON.parse((await viaProxy(plane, "GET", verification, sameOrigin(tailnet.cookie))).body)).toHaveProperty("revisions");
    const cli = connect("tasks.read", { api: `http://127.0.0.1:${plane.localPort}`, credential: credentialPath(plane.config.dir) });
    expect(await cli.request("GET", "/api/tasks")).toEqual(expect.arrayContaining([expect.objectContaining({ id: hidden })]));
    expect(await cli.request("GET", task)).toMatchObject({ id: taskId, repo_path: repo });

    plane.db.prepare("UPDATE tasks SET updated_at = ? WHERE id = ?").run(fake, taskId);
    for (const send of [drive, direct]) {
      const malformed = await send("GET", task, signedIn);
      expect(malformed.status).toBe(500);
      expect(JSON.parse(malformed.body)).toEqual({ error: "mission read unavailable" });
    }

    const other = await startRemoteRig({ publicRemote: true });
    try {
      await other.built.app.listenPublicRemote!();
      expect((await viaPlane(other.config.api.publicRemote!.transport.socketPath, "GET", "/api/tasks", signedIn)).status).toBe(401);
      // Even a valid session row in this DB is rejected if its workspace differs.
      plane.db.prepare("UPDATE remote_sessions SET workspace_id = 'different-workspace' WHERE audience LIKE 'public:%'").run();
      expect((await drive("GET", "/api/tasks", signedIn)).status).toBe(401);
    } finally { await other.close(); }
  }, 30_000);

  it.each([
    { grants: ["tasks.read"], expected: [200, 200, 403, 403] },
    { grants: ["routing.read"], expected: [403, 403, 200, 403] },
    { grants: ["verification.read"], expected: [403, 403, 403, 200] },
  ])("requires each public grant independently: $grants", async ({ grants, expected }) => {
    const plane = await startReads(grants);
    const { taskId } = seedMissions(plane);
    const signedIn = [...ORIGIN, "Cookie", await browserCookie()];
    const paths = ["/api/tasks", `/api/tasks/${taskId}`, `/api/tasks/${taskId}/routing`, `/api/sessions/${sessionId(1)}/verification`];
    for (const [i, path] of paths.entries()) {
      const proxied = await drive("GET", path, signedIn);
      const direct = await viaPlane(opts.planeSocketPath, "GET", path, signedIn);
      expect(proxied.status, path).toBe(expected[i]);
      expect(direct.status, path).toBe(expected[i]);
      if (i === 1 && expected[i] === 200) expect(JSON.parse(proxied.body).verificationSessionId).toBeNull();
    }
  }, 15_000);

  it("enforces the Plane session budget across direct and proxied reads without touching idle expiry", async () => {
    const plane = await startReads(["tasks.read"], { readsPerMinutePerSession: 2 });
    const signedIn = [...ORIGIN, "Cookie", await browserCookie()];
    const read = () => viaPlane(opts.planeSocketPath, "GET", "/api/tasks", signedIn);
    const sessionRow = () => plane.db.prepare("SELECT last_interactive_at FROM remote_sessions WHERE audience LIKE 'public:%'").get();
    const before = sessionRow();
    plane.clock.now = new Date(plane.clock.now.getTime() + 1000);
    expect((await read()).status).toBe(200);
    expect((await drive("GET", "/api/tasks", signedIn)).status).toBe(200);
    for (const result of [await read(), await drive("GET", "/api/tasks", signedIn)]) {
      expect(result.status).toBe(429);
      expect(result.headers["retry-after"]).toMatch(/^[1-9][0-9]?$/);
    }
    expect(sessionRow()).toEqual(before);
    plane.clock.now = new Date(plane.clock.now.getTime() + 60_000);
    expect((await read()).status).toBe(200);
  }, 15_000);

  it("bounds unauthenticated direct Plane reads by IP and instance before session lookup", async () => {
    const plane = await startReads(["tasks.read"]);
    const direct = (ip: string) => viaPlane(opts.planeSocketPath, "GET", "/api/tasks", ORIGIN, ip);
    for (let i = 0; i < 180; i++) expect((await direct(IP)).status).toBe(401);
    const limited = await direct("::ffff:c000:021f");
    expect(limited.status).toBe(429);
    expect(limited.headers["retry-after"]).toMatch(/^[1-9][0-9]?$/);
    for (let i = 181; i < 480; i++) expect((await direct(`2001:db8::${i}`)).status).toBe(401);
    expect((await direct("2001:db8::1")).status).toBe(429);
    plane.clock.now = new Date(plane.clock.now.getTime() + 60_000);
    expect((await direct(IP)).status).toBe(401);
  }, 20_000);

  it("bounds Gateway admission by cookie digest, canonical client IP and instance under churn", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse(time));
    let forwarded = 0;
    try {
      await listener((_req, res) => {
        forwarded++;
        res.writeHead(401, { "content-type": "application/json; charset=utf-8" }).end('{"error":"unauthenticated"}');
      });
      const send = (ip: string, cookie: string) => viaGateway(opts.socketPath, "GET", "/api/tasks",
        [...ORIGIN, "Cookie", `__Host-acp_remote_session=${cookie}`], ["Host", HOST, "X-Acp-Ingress-Client-Ip", ip]);
      for (let i = 0; i < 120; i++) expect((await send(IP, fake)).status).toBe(401);
      const limited = await send("192.0.2.33", fake);
      expect(limited.status).toBe(429);
      expect(limited.headers["retry-after"]).toBe("60");
      expect(limited.headers["access-control-allow-origin"]).toBe(WEB);
      for (let i = 120; i < 180; i++) expect((await send("::ffff:c000:021f", `FAKE-${i}-not-real`)).status).toBe(401);
      expect((await send(IP, "FAKE-over-limit-not-real")).status).toBe(429);
      for (let i = 182; i < 480; i++) expect((await send(`2001:db8::${i}`, `FAKE-${i}-not-real`)).status).toBe(401);
      expect(forwarded).toBe(478);
      expect((await send("2001:db8::1", "FAKE-global-not-real")).status).toBe(429);
      clock.mockReturnValue(Date.parse(time) + 60_000);
      expect((await send(IP, fake)).status).toBe(401);
      expect(forwarded).toBe(479);
    } finally { clock.mockRestore(); }
  }, 20_000);

  it("rejects unexpected successful and error payloads from the pinned Plane socket", async () => {
    const task = "/api/tasks/AG-one";
    const body = { id: "AG-one", repository: "example", state: "CREATED", createdAt: time, updatedAt: time, verificationSessionId: null };
    let payload = JSON.stringify(body);
    let status = 200;
    await listener((_req, res) => res.writeHead(status, { "content-type": "application/json; charset=utf-8" }).end(payload));
    expect((await drive("GET", task, ORIGIN)).status).toBe(200);
    for (const invalid of [
      JSON.stringify({ ...body, goal: fake }), JSON.stringify({ ...body, id: "AG-other" }),
      JSON.stringify({ ...body, repository: "/private/repo" }), JSON.stringify({ ...body, state: fake }),
      JSON.stringify({ ...body, verificationSessionId: fake }), payload.replace('"id":', `"id":"${fake}","id":`),
    ]) {
      payload = invalid;
      const response = await drive("GET", task, ORIGIN);
      expect(response.status).toBe(502);
      expect(response.body).not.toContain(fake);
    }
    status = 500;
    payload = JSON.stringify({ error: fake });
    expect((await drive("GET", task, ORIGIN)).status).toBe(502);
  });

  it("keeps OIDC, session, alias projection, CSRF and logout in the Plane across a Gateway restart", async () => {
    rig = await startRemoteRig({ publicRemote: true });
    await rig.built.app.listenPublicRemote!();
    const cfg = rig.config.api.publicRemote!;
    const planeSocketPath = cfg.transport.socketPath;
    opts = { ...opts, planeSocketPath, planeGroupId: cfg.transport.groupId, oidcAuthorizationEndpoint: `${rig.issuer.issuer}/authorize`, oidcClientId: rig.issuer.clientId };
    rig.config.repoAllowlist.push(rig.home);
    rig.config.mcp.repos.example = rig.home;
    gateway = await startPublicGateway(opts);
    expect(lstatSync(opts.socketPath).mode & 0o7777).toBe(0o660);
    expect((await drive("GET", SESSION, ORIGIN)).status).toBe(401);
    const forged = ["Forwarded", "for=198.51.100.1", "X-Forwarded-For", "198.51.100.1", "X-Forwarded-Proto", "http",
      "X-Forwarded-Host", "evil.invalid", "X-Remote-User", fake, "Tailscale-User-Login", fake, "Authorization", `Bearer ${fake}`];
    const login = await drive("GET", LOGIN, forged);
    expect(login.status).toBe(303);
    const loginCookie = cookieOf(login.headers["set-cookie"], "__Host-acp_login")!;
    const idp = await fetch(login.headers.location!, { redirect: "manual" });
    const redirect = new URL(idp.headers.get("location")!);
    expect(redirect.origin).toBe(API);
    const callback = await drive("GET", redirect.pathname + redirect.search, ["Cookie", loginCookie]);
    expect(callback.status).toBe(303);
    expect(callback.headers.location).toBe(`${WEB}/`);
    expect(callback.headers["set-cookie"]).toEqual([
      expect.stringMatching(/^__Host-acp_remote_session=.+; HttpOnly; Secure; SameSite=Strict; Path=\/; Max-Age=\d+$/),
      "__Host-acp_login=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0",
    ]);
    expect((await drive("GET", redirect.pathname + redirect.search, ["Cookie", loginCookie])).status).toBe(400);
    const session = cookieOf(callback.headers["set-cookie"], "__Host-acp_remote_session")!;
    const signedIn = [...ORIGIN, "Cookie", session];
    const me = await drive("GET", SESSION, signedIn);
    expect(me.status).toBe(200);
    expect(me.headers["access-control-allow-origin"]).toBe(WEB);
    expect(me.headers["access-control-allow-credentials"]).toBe("true");
    const { csrfToken, grants } = JSON.parse(me.body);
    expect(grants).toEqual(["tasks.read"]);
    const aliases = await drive("GET", WORKSPACE, signedIn);
    expect(aliases.status).toBe(200);
    expect(JSON.parse(aliases.body)).toEqual({ workspace: "personal", repoAllowlist: ["example"] });
    expect(aliases.body).not.toContain(rig.home);
    expect((await drive("GET", WORKSPACE, ["Origin", "https://evil.example.invalid", "Cookie", session])).status).toBe(403);

    const readPreflight = await drive("OPTIONS", WORKSPACE, [...ORIGIN, "Access-Control-Request-Method", "GET"]);
    expect(readPreflight.status).toBe(204);
    expect(readPreflight.headers["access-control-allow-methods"]).toBe("GET");
    expect(readPreflight.headers["access-control-allow-headers"]).toBeUndefined();
    const writePreflight = await drive("OPTIONS", "/api/auth/activity", [...ORIGIN, "Access-Control-Request-Method", "POST", "Access-Control-Request-Headers", "X-CSRF-Token"]);
    expect(writePreflight.status).toBe(204);
    expect(writePreflight.headers["access-control-allow-methods"]).toBe("POST");
    expect(writePreflight.headers["access-control-allow-headers"]).toBe("x-csrf-token");
    expect((await drive("POST", "/api/auth/activity", [...signedIn, "X-CSRF-Token", fake])).status).toBe(403);
    expect((await drive("POST", "/api/auth/activity", [...signedIn, "X-CSRF-Token", csrfToken])).status).toBe(200);

    const tailnet = await ownerSession(rig);
    expect((await viaProxy(rig, "GET", SESSION, sameOrigin(session))).status).toBe(401);
    expect((await drive("GET", SESSION, [...ORIGIN, "Cookie", tailnet.cookie])).status).toBe(401);

    await gateway.close();
    expect(existsSync(opts.socketPath)).toBe(false);
    expect(existsSync(planeSocketPath)).toBe(true);
    gateway = await startPublicGateway(opts);
    expect((await drive("GET", WORKSPACE, signedIn)).status).toBe(200);
    expect((await drive("POST", "/api/auth/logout", signedIn)).status).toBe(403);
    const logout = await drive("POST", "/api/auth/logout", [...signedIn, "X-CSRF-Token", csrfToken]);
    expect(logout.status).toBe(204);
    expect(logout.headers["set-cookie"]).toEqual(["__Host-acp_remote_session=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0"]);
    expect((await drive("GET", WORKSPACE, signedIn)).status).toBe(401);
    expect((await viaProxy(rig, "GET", SESSION, sameOrigin(tailnet.cookie))).status).toBe(200);

    // Prove the privileged TCP endpoint is live while a missing UDS still returns 502.
    const local = `http://127.0.0.1:${rig.localPort}${WORKSPACE}`;
    expect((await fetch(local, { headers: rig.bearer() })).status).toBe(200);
    await gateway.close();
    gateway = await startPublicGateway({ ...opts, planeSocketPath: join(dirname(planeSocketPath), "missing.sock") });
    expect((await drive("GET", SESSION, ORIGIN)).status).toBe(502);
    expect((await fetch(local, { headers: rig.bearer() })).status).toBe(200);
  }, 30_000);

  it("builds canonical headers and denies malformed requests before forwarding", async () => {
    const seen: string[][] = [];
    await listener((req, res) => {
      seen.push(req.rawHeaders);
      res.writeHead(401, { "content-type": "application/json; charset=utf-8" }).end("{}");
    });
    const stripped = ["Authorization", `Bearer ${fake}`, "Forwarded", "for=198.51.100.1", "X-Forwarded-For", "198.51.100.1",
      "X-Forwarded-Proto", "http", "Tailscale-User-Login", fake, "X-Remote-User", fake, "Accept", "*/*"];
    expect((await drive("GET", WORKSPACE, [...ORIGIN, ...stripped])).status).toBe(401);
    expect(seen).toEqual([["host", HOST, "x-forwarded-host", HOST, "x-forwarded-proto", "https", "x-forwarded-for", IP, "connection", "close", "origin", WEB]]);

    for (const [method, path, headers, status] of [
      ["GET", WORKSPACE, ["Host", HOST], 400], ["GET", WORKSPACE, ["host", "evil.invalid"], 400],
      ["GET", WORKSPACE, ["X-Acp-Ingress-Client-Ip", IP], 400],
      ["GET", WORKSPACE, ["X-Forwarded-For", IP, "x-forwarded-for", IP], 400],
      ["GET", WORKSPACE, [...ORIGIN, ...ORIGIN], 400],
      ["GET", WORKSPACE, ["Cookie", `__Host-acp_remote_session=${fake}; __Host-acp_remote_session=${fake}`], 400],
      ["GET", WORKSPACE, ["Cookie", `__Host-acp_session=${fake}`], 400],
      ["GET", WORKSPACE, ["Connection", "close, X-CSRF-Token"], 400],
      ["GET", WORKSPACE, ["Content-Length", "1"], 400], ["GET", WORKSPACE, ["Transfer-Encoding", "chunked"], 400],
      ["POST", "/api/auth/activity", ["Content-Type", "application/json"], 400],
      ["GET", WORKSPACE, ["X-CSRF-Token", fake], 400],
      ["HEAD", WORKSPACE, [], 404], ["POST", WORKSPACE, [], 404],
      ["GET", "/api/tasks?", [], 400], ["POST", "/api/tasks/123/start", [], 404],
      ["GET", "/api/tasks/123/events/stream", [], 404], ["POST", "/api/auth/public-remote/revoke-all", [], 404],
      ["GET", "/api/auth/bootstrap", [], 404], ["GET", "/%61pi/workspace", [], 404], ["GET", "/api//workspace", [], 404],
      ["GET", `${API}${WORKSPACE}`, [], 404], ["GET", `${WORKSPACE}?access_token=${fake}`, [], 400],
      ["GET", CALLBACK, [], 400], ["GET", `${CALLBACK}?code=${fake}&state=a&state=b`, [], 400],
      ["GET", `${CALLBACK}?code=${fake}&st%61te=a`, [], 400], ["GET", `${CALLBACK}?code=%FF&state=a`, [], 400],
      ["GET", `${CALLBACK}?code=${fake}&state=a&return_to=elsewhere`, [], 400],
      ["OPTIONS", "/api/tasks", [...ORIGIN, "Access-Control-Request-Method", "HEAD"], 404],
      ["OPTIONS", WORKSPACE, [...ORIGIN, "Access-Control-Request-Method", "POST"], 404],
      ["OPTIONS", WORKSPACE, [...ORIGIN, "Access-Control-Request-Method", "GET", "Access-Control-Request-Headers", "authorization"], 403],
    ] as const) {
      expect((await drive(method, path, [...headers])).status, `${method} ${status}`).toBe(status);
    }
    expect((await viaGateway(opts.socketPath, "GET", LOGIN, [], ["Host", HOST, "X-Forwarded-For", IP])).status).toBe(403);
    expect((await viaGateway(opts.socketPath, "GET", LOGIN, [], ["Host", HOST, "X-Acp-Ingress-Client-Ip", `${IP}, 198.51.100.2`])).status).toBe(403);
    expect((await viaGateway(opts.socketPath, "GET", LOGIN, [], ["Host", "evil.invalid", "X-Acp-Ingress-Client-Ip", IP])).status).toBe(421);

    const rawHeaders = `Host: ${HOST}\r\nX-Acp-Ingress-Client-Ip: ${IP}\r\n`;
    const wire = `GET ${WORKSPACE} HTTP/1.1\r\n${rawHeaders}`;
    expect(await rawRequest(opts.socketPath, `${wire}Content-Length: 0\r\nContent-Length: 0\r\n\r\n`)).toMatch(/^HTTP\/1.1 400/);
    expect(await rawRequest(opts.socketPath, `${wire}Content-Length: 0\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n`)).toMatch(/^HTTP\/1.1 400/);
    expect(await rawRequest(opts.socketPath, `${wire}Expect: 100-continue\r\n\r\n`)).toMatch(/^HTTP\/1.1 400/);
    expect(await rawRequest(opts.socketPath, `${wire}Upgrade: websocket\r\nConnection: upgrade\r\n\r\n`)).toMatch(/^HTTP\/1.1 400/);
    expect(seen).toHaveLength(1);
  });

  it("returns generic errors for invalid upstream headers, cookies, redirects and incomplete responses", async () => {
    const callbackPath = `${CALLBACK}?code=${fake}&state=${fake}`;
    const cookie = `__Host-acp_remote_session=${fake}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=60`;
    const clear = "__Host-acp_login=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0";
    let mode = 0;
    await listener((_req, res) => {
      switch (mode) {
        case 0: res.writeHead(303, { location: `https://evil.invalid/?code=${fake}`, "set-cookie": [cookie, clear] }).end(); break;
        case 1: res.writeHead(303, { location: `${WEB}/?code=${fake}`, "set-cookie": [cookie, clear] }).end(); break;
        case 2: res.writeHead(303, { location: `${WEB}/`, "set-cookie": [`${cookie}; Domain=example.invalid`, clear] }).end(); break;
        case 3: res.writeHead(303, { location: `${WEB}/`, "set-cookie": [cookie, cookie, clear] }).end(); break;
        case 4: res.writeHead(303, { location: `${opts.oidcAuthorizationEndpoint}/other?state=${fake}` }).end(); break;
        case 5: res.writeHead(200, { "content-type": "application/json; charset=utf-8", "x-unreviewed": fake }).end("{}"); break;
        case 6: res.writeHead(200, { "content-type": "application/json; charset=utf-8", "access-control-allow-origin": "*" }).end("{}"); break;
        case 7: res.writeHead(200, { "content-type": "application/json; charset=utf-8", "content-length": "10" }).end("{}"); break;
        case 8: res.writeHead(200, { "content-type": "text/event-stream" }).end("data: {}\n\n"); break;
        default: res.writeHead(200, { "content-type": "application/json; charset=utf-8" }).end(" ".repeat(65537));
      }
    });
    for (mode = 0; mode < 10; mode++) {
      const answer = await drive("GET", mode < 4 ? callbackPath : mode === 4 ? LOGIN : WORKSPACE, ORIGIN);
      expect(answer.status, `response case ${mode}`).toBe(502);
      expect(answer.headers.location).toBeUndefined();
      expect(answer.headers["set-cookie"]).toBeUndefined();
      expect(answer.headers["access-control-allow-origin"]).toBeUndefined();
      expect(answer.body).toBe('{"error":"Plane unavailable"}');
    }
  });

  it("preserves occupied paths, rejects unsafe config and never dials a TCP endpoint", async () => {
    await expect(startPublicGateway({ ...opts, planeSocketPath: "http://127.0.0.1:4444" })).rejects.toThrow("filesystem socket path");
    await expect(startPublicGateway({ ...opts, planeSocketPath: opts.socketPath })).rejects.toThrow("separate directories");
    await expect(startPublicGateway({ ...opts, oidcAuthorizationEndpoint: "https://issuer.example.invalid/authorize?" })).rejects.toThrow("OIDC redirect");
    chmodSync(dirname(opts.socketPath), 0o770);
    await expect(startPublicGateway(opts)).rejects.toThrow("Unsafe Gateway socket directory");
    chmodSync(dirname(opts.socketPath), 0o750);
    writeFileSync(opts.socketPath, "occupied");
    await expect(startPublicGateway(opts)).rejects.toThrow("EADDRINUSE");
    expect(lstatSync(opts.socketPath).isFile()).toBe(true);
    rmSync(opts.socketPath);
    const privileged = createServer((_req, res) => res.end("privileged"));
    let connections = 0;
    privileged.on("connection", () => { connections++; });
    await new Promise<void>((resolve) => privileged.listen(0, "127.0.0.1", resolve));
    try {
      gateway = await startPublicGateway(opts);
      expect((await drive("GET", LOGIN)).status).toBe(502);
      writeFileSync(opts.planeSocketPath, "unavailable", { mode: 0o660 });
      expect((await drive("GET", WORKSPACE, ORIGIN)).status).toBe(502);
      rmSync(opts.planeSocketPath);
      const fixturePath = join(dirname(opts.planeSocketPath), "disposable.sock");
      const fixture = createServer();
      await new Promise<void>((resolve, reject) => fixture.once("error", reject).listen(fixturePath, resolve));
      try {
        chmodSync(fixturePath, 0o660);
        linkSync(fixturePath, opts.planeSocketPath);
      } finally { await new Promise<void>((resolve) => fixture.close(() => resolve())); }
      expect(lstatSync(opts.planeSocketPath).isSocket()).toBe(true);
      expect((await drive("GET", WORKSPACE, ORIGIN)).status).toBe(502);
      expect(connections).toBe(0);
    } finally { await new Promise<void>((resolve) => privileged.close(() => resolve())); }
  });

  it("refuses a live socket when the pinned Plane UID or GID differs", async () => {
    let routed = 0;
    await listener((_req, res) => {
      routed++;
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" }).end("{}");
    });
    expect((await drive("GET", WORKSPACE, ORIGIN)).status).toBe(200);
    expect(routed).toBe(1);
    for (const pins of [{ planeUserId: opts.planeUserId + 1 }, { planeGroupId: opts.planeGroupId + 1 }]) {
      await gateway!.close();
      gateway = await startPublicGateway({ ...opts, ...pins });
      expect((await drive("GET", WORKSPACE, ORIGIN)).status).toBe(502);
      expect(routed).toBe(1);
    }
    await gateway!.close();
    gateway = await startPublicGateway(opts);
    const otherGroup = process.getgroups!().find((gid) => gid !== opts.planeGroupId);
    if (otherGroup !== undefined) {
      chownSync(opts.planeSocketPath, opts.planeUserId, otherGroup);
      expect((await drive("GET", WORKSPACE, ORIGIN)).status).toBe(502);
      expect(routed).toBe(1);
    }
  });

  it("publishes exactly one listener during competing starts and cleans up on close", async () => {
    const longParent = join(root, "i".repeat(104 - Buffer.byteLength(root)));
    mkdirSync(longParent);
    chmodSync(longParent, 0o750);
    opts.socketPath = join(longParent, "g");
    expect(Buffer.byteLength(opts.socketPath)).toBe(107);
    const mask = process.umask(0);
    try {
      const first = startPublicGateway(opts);
      expect(existsSync(opts.socketPath)).toBe(false);
      const second = startPublicGateway(opts);
      const results = await Promise.allSettled([first, second]);
      const listeners = results.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
      [gateway] = listeners;
      await Promise.all(listeners.slice(1).map((extra) => extra.close()));
      expect(listeners).toHaveLength(1);
      expect(results).toContainEqual(expect.objectContaining({
        status: "rejected", reason: expect.objectContaining({ message: expect.stringContaining("EADDRINUSE") }),
      }));
      expect(lstatSync(opts.socketPath).mode & 0o7777).toBe(0o660);
      expect(process.umask()).toBe(0);
      expect((await drive("GET", WORKSPACE, ORIGIN)).status).toBe(502);
      await gateway!.close();
      expect(readdirSync(dirname(opts.socketPath))).toEqual([]);
    } finally { process.umask(mask); }
  });

  it("cleans the ingress stage when shutdown aborts initialization", async () => {
    const shutdown = new AbortController();
    const startup = startPublicGateway(opts, shutdown.signal);
    shutdown.abort();
    await expect(startup).rejects.toMatchObject({ name: "AbortError" });
    expect(readdirSync(dirname(opts.socketPath))).toEqual([]);
    gateway = await startPublicGateway(opts);
    expect((await drive("GET", WORKSPACE, ORIGIN)).status).toBe(502);
  });

  it("drains an active exchange on shutdown and aborts upstream on client disconnect", async () => {
    const socketClosed: Promise<unknown>[] = [];
    let release: (() => void) | undefined;
    await listener((req, res) => {
      socketClosed.push(once(req.socket, "close"));
      release = () => res.writeHead(200, { "content-type": "application/json; charset=utf-8" }).end("{}");
    });
    const abandoned = createConnection(opts.socketPath);
    abandoned.on("error", () => undefined);
    abandoned.write(`GET ${WORKSPACE} HTTP/1.1\r\nHost: ${HOST}\r\nX-Acp-Ingress-Client-Ip: ${IP}\r\n\r\n`);
    await expect.poll(() => socketClosed.length).toBe(1);
    abandoned.destroy();
    await socketClosed[0];

    const active = drive("GET", WORKSPACE, ORIGIN);
    await expect.poll(() => socketClosed.length).toBe(2);
    const done = gateway!.close();
    expect(gateway!.close()).toBe(done);
    release!();
    expect((await active).status).toBe(200);
    await done;
    await socketClosed[1];
    expect(existsSync(opts.socketPath)).toBe(false);

    gateway = await startPublicGateway(opts);
    const stalled = drive("GET", WORKSPACE, ORIGIN).catch((error: NodeJS.ErrnoException) => error.code);
    await expect.poll(() => socketClosed.length).toBe(3);
    await gateway.close();
    expect(await stalled).toBe("ECONNRESET");
    await socketClosed[2];
    expect(existsSync(opts.socketPath)).toBe(false);
  }, 15_000);

  it("starts the standalone process, emits no auth inputs and removes the socket on SIGTERM", async () => {
    const requireApi = createRequire(new URL("../../api/package.json", import.meta.url));
    const main = fileURLToPath(new URL("../src/public-main.ts", import.meta.url));
    const child = spawn(process.execPath, ["--import", requireApi.resolve("tsx"), main], {
      env: {
        ACP_PUBLIC_GATEWAY_SOCKET: opts.socketPath, ACP_PUBLIC_GATEWAY_INGRESS_GID: String(opts.ingressGroupId),
        ACP_PUBLIC_PLANE_SOCKET: opts.planeSocketPath, ACP_PUBLIC_API_ORIGIN: API, ACP_PUBLIC_WEB_ORIGIN: WEB,
        ACP_PUBLIC_PLANE_UID: String(opts.planeUserId), ACP_PUBLIC_PLANE_GID: String(opts.planeGroupId),
        ACP_PUBLIC_OIDC_AUTHORIZE_URL: opts.oidcAuthorizationEndpoint, ACP_PUBLIC_OIDC_CLIENT_ID: opts.oidcClientId,
      }, stdio: ["ignore", "pipe", "pipe"],
    });
    const exited = once(child, "close");
    let output = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk: Buffer) => { output += chunk.toString(); });
    try {
      await expect.poll(() => output, { timeout: 10_000 }).toMatch(/Public Gateway listening/);
      const answer = await drive("GET", `${CALLBACK}?code=${fake}&state=${fake}`, ["Authorization", fake, "Cookie", `__Host-acp_login=${fake}.${fake}`]);
      expect(answer.status).toBe(502);
      child.kill("SIGTERM");
      expect(await exited).toEqual([0, null]);
      expect(output).toBe("Public Gateway listening on its ingress socket\n");
      expect(existsSync(opts.socketPath)).toBe(false);
    } finally {
      child.kill("SIGKILL");
      await exited;
    }
  }, 20_000);
});
