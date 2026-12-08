import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { randomUUID } from "node:crypto";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { OidcClient, ownerPinMatches } from "@agent-plane/oidc";

const COOKIE = "acp_gateway_session";
const SESSION_IDLE_TTL_MS = 30 * 60_000;
const SESSION_ABSOLUTE_TTL_MS = 12 * 60 * 60_000;
const BODY_LIMIT = 64 * 1024;
const TASK_ID = "[A-Za-z0-9_-]{1,128}";

export interface GatewayOptions {
  appOrigin: string;
  apiOrigin: string;
  upstreamOrigin: string;
  upstreamToken: string;
  upstreamCapabilities: readonly string[];
  /** Public UI paths map only to these operator-approved aliases. */
  repositories: Record<string, string>;
  owner: { issuer: string; subject: string };
  oidc: { issuer: string; clientId: string; clientSecret: string };
  /** This package is a loopback-only exercise; production is refused unconditionally. */
  allowLocalPrototype: boolean;
  audit?: (entry: { at: string; actor: string; operation: string; outcome: string }) => void;
}

interface LoginState { state: string; nonce: string; verifier: string; expires: number }
interface BrowserSession { csrf: string; idleExpires: number; absoluteExpires: number; readCount: number; writeCount: number; windowAt: number }

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const safeEqual = (a: string, b: string) => {
  const left = Buffer.from(a); const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};
const random = (bytes = 32) => randomBytes(bytes).toString("base64url");

export function createGateway(opts: GatewayOptions): { app: FastifyInstance; oidc: OidcClient } {
  if (!opts.allowLocalPrototype || process.env.NODE_ENV === "production") throw new Error("gateway-poc refuses non-local or production execution");
  const appUrl = new URL(opts.appOrigin);
  const apiUrl = new URL(opts.apiOrigin);
  const upstreamUrl = new URL(opts.upstreamOrigin);
  if (appUrl.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(appUrl.hostname)) throw new Error("POC app origin must be loopback HTTP");
  if (apiUrl.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(apiUrl.hostname)) throw new Error("POC API origin must be loopback HTTP");
  if (upstreamUrl.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(upstreamUrl.hostname)) throw new Error("POC Plane upstream must be loopback HTTP");
  if (new URL(opts.oidc.issuer).protocol !== "http:" || !["127.0.0.1", "localhost"].includes(new URL(opts.oidc.issuer).hostname)) throw new Error("POC OIDC issuer must be loopback HTTP");
  if (opts.upstreamToken.length < 24 || !opts.oidc.clientSecret.startsWith("FAKE-")) throw new Error("POC needs a temporary Plane credential and fake OIDC secret");
  if (opts.owner.issuer !== opts.oidc.issuer || !opts.owner.subject.startsWith("FAKE-")) throw new Error("POC owner pin must exactly match the fake issuer");
  const oidc = new OidcClient({ issuer: opts.oidc.issuer, clientId: opts.oidc.clientId, clientSecret: () => opts.oidc.clientSecret, redirectUri: `${opts.apiOrigin}/api/auth/callback` });
  const sessions = new Map<string, BrowserSession>();
  const loginStates = new Map<string, LoginState>();
  const limiter = new Map<string, { streams: number }>();
  const startKeys = new Map<string, string>();
  const loginLimits = new Map<string, { started: number; count: number }>();
  const audit = opts.audit ?? (() => undefined);
  const app = Fastify({ logger: false, bodyLimit: BODY_LIMIT, trustProxy: false });

  app.addHook("onRequest", async (req, reply) => {
    if (req.headers.host !== apiUrl.host) return reply.code(421).send({ error: "host rejected" });
    const origin = req.headers.origin;
    if (origin && origin !== appUrl.origin) return reply.code(403).send({ error: "origin rejected" });
    if (req.method === "OPTIONS") {
      if (origin !== appUrl.origin) return reply.code(403).send({ error: "origin rejected" });
      reply.header("access-control-allow-origin", appUrl.origin)
        .header("access-control-allow-credentials", "true")
        .header("access-control-allow-methods", "GET,POST,OPTIONS")
        .header("access-control-allow-headers", "content-type,x-csrf-token")
        .header("vary", "Origin");
      return reply.code(204).send();
    }
    if (origin === appUrl.origin) reply.header("access-control-allow-origin", appUrl.origin).header("access-control-allow-credentials", "true").header("vary", "Origin");
    reply.header("cache-control", "no-store").header("x-content-type-options", "nosniff").header("referrer-policy", "no-referrer").header("x-frame-options", "DENY");
  });

  function getSession(req: FastifyRequest): { key: string; session: BrowserSession } | null {
    const values = (req.headers.cookie ?? "").split(";").map((x) => x.trim()).filter((x) => x.startsWith(`${COOKIE}=`));
    if (values.length !== 1) return null;
    const raw = values[0]!.slice(COOKIE.length + 1);
    const key = hash(raw); const session = sessions.get(key);
    if (!session || session.idleExpires <= Date.now() || session.absoluteExpires <= Date.now()) { sessions.delete(key); return null; }
    return { key, session };
  }
  const requireSession = (req: FastifyRequest, reply: FastifyReply) => {
    const found = getSession(req);
    if (!found) { audit({ at: new Date().toISOString(), actor: "anonymous", operation: "api", outcome: "unauthorized" }); reply.code(401).send({ error: "unauthenticated", mode: "remote" }); return null; }
    const origin = req.headers.origin;
    const navigationPath = new URL(req.raw.url ?? "/", opts.apiOrigin).pathname;
    const markdownNavigation = new RegExp(`^/api/tasks/${TASK_ID}/files/(progress|handoff)\\.md$`).test(navigationPath);
    const sameSiteReadNavigation = req.method === "GET" && markdownNavigation && origin === undefined && req.headers["sec-fetch-site"] === "same-site" && req.headers["sec-fetch-mode"] === "navigate" && req.headers["sec-fetch-dest"] === "document";
    if (origin !== appUrl.origin && !sameSiteReadNavigation) { reply.code(403).send({ error: "origin rejected" }); return null; }
    if (["POST", "PUT", "PATCH", "DELETE"].includes(req.method)) {
      const token = req.headers["x-csrf-token"];
      if (typeof token !== "string" || !safeEqual(token, found.session.csrf)) { reply.code(403).send({ error: "csrf rejected" }); return null; }
    }
    return found;
  };

  app.get("/api/auth/login", async (_req, reply) => {
    const ip = _req.ip; const now = Date.now(); const limit = loginLimits.get(ip) ?? { started: now, count: 0 };
    if (now - limit.started >= 60_000) { limit.started = now; limit.count = 0; }
    if (++limit.count > 5) return reply.code(429).header("retry-after", "60").send({ error: "login rate limited" });
    loginLimits.set(ip, limit);
    const state = random(); const nonce = random(); const verifier = random(48);
    loginStates.set(hash(state), { state, nonce, verifier, expires: Date.now() + 5 * 60_000 });
    return reply.redirect(await oidc.authorizationUrl({ state, nonce, codeVerifier: verifier }));
  });
  app.get<{ Querystring: { code?: string; state?: string } }>("/api/auth/callback", async (req, reply) => {
    const { code, state } = req.query;
    if (!code || !state) return reply.code(400).send({ error: "login rejected" });
    const stateKey = hash(state); const pending = loginStates.get(stateKey); loginStates.delete(stateKey);
    if (!pending || pending.expires <= Date.now() || !safeEqual(state, pending.state)) return reply.code(401).send({ error: "login rejected" });
    try {
      const claims = await oidc.verifyCallback({ code, codeVerifier: pending.verifier, nonce: pending.nonce });
      if (!ownerPinMatches(claims, opts.owner)) {
        audit({ at: new Date().toISOString(), actor: hash(String(claims.sub)).slice(0, 16), operation: "login", outcome: "owner_rejected" });
        return reply.code(403).send({ error: "owner rejected" });
      }
    } catch { return reply.code(401).send({ error: "login rejected" }); }
    const raw = random(); const key = hash(raw);
    const createdAt = Date.now();
    sessions.set(key, { csrf: random(), idleExpires: createdAt + SESSION_IDLE_TTL_MS, absoluteExpires: createdAt + SESSION_ABSOLUTE_TTL_MS, readCount: 0, writeCount: 0, windowAt: createdAt });
    reply.header("set-cookie", `${COOKIE}=${raw}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_ABSOLUTE_TTL_MS / 1000}`);
    return reply.redirect(opts.appOrigin);
  });
  app.get("/api/auth/session", async (req, reply) => {
    const found = requireSession(req, reply); if (!found) return;
    return { mode: "gateway", csrfToken: found.session.csrf, idleExpiresAt: new Date(found.session.idleExpires).toISOString(), expiresAt: new Date(found.session.absoluteExpires).toISOString(), idleTtlSeconds: SESSION_IDLE_TTL_MS / 1000 };
  });
  app.post("/api/auth/logout", async (req, reply) => {
    const found = requireSession(req, reply); if (!found) return;
    sessions.delete(found.key);
    reply.header("set-cookie", `${COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
    return { ok: true };
  });
  app.post("/api/auth/activity", async (req, reply) => {
    const found = requireSession(req, reply); if (!found) return;
    found.session.idleExpires = Math.min(Date.now() + SESSION_IDLE_TTL_MS, found.session.absoluteExpires);
    return { ok: true, idleExpiresAt: new Date(found.session.idleExpires).toISOString() };
  });

  app.route({ method: ["GET", "POST"], url: "/api/*", handler: async (req, reply) => {
    const found = requireSession(req, reply); if (!found) return;
    const rawTarget = req.raw.url ?? "";
    if (/%2f|%5c|\\|\/\/|\/(?:\.\.?)(?:\/|\?|$)/i.test(rawTarget)) return reply.code(400).send({ error: "path rejected" });
    const url = new URL(rawTarget, opts.apiOrigin);
    const path = url.pathname;
    const id = `(${TASK_ID})`;
    const rules: Array<{ method: string; pattern: RegExp; grant: string; name: string; write?: boolean; stream?: boolean }> = [
      { method: "GET", pattern: /^\/api\/workspace$/, grant: "tasks.read", name: "workspace.read" },
      { method: "GET", pattern: /^\/api\/tasks$/, grant: "tasks.read", name: "tasks.list" },
      { method: "GET", pattern: new RegExp(`^/api/tasks/${id}$`), grant: "tasks.read", name: "task.read" },
      { method: "GET", pattern: new RegExp(`^/api/tasks/${id}/files/(progress|handoff)\\.md$`), grant: "tasks.read", name: "task.file.read" },
      { method: "GET", pattern: new RegExp(`^/api/tasks/${id}/events$`), grant: "events.read", name: "events.read" },
      { method: "GET", pattern: new RegExp(`^/api/tasks/${id}/events/stream$`), grant: "events.stream", name: "events.stream", stream: true },
      { method: "POST", pattern: /^\/api\/tasks$/, grant: "tasks.create", name: "task.create", write: true },
      { method: "POST", pattern: new RegExp(`^/api/tasks/${id}/route$`), grant: "tasks.route", name: "task.route", write: true },
      { method: "POST", pattern: new RegExp(`^/api/tasks/${id}/start$`), grant: "tasks.start", name: "task.start", write: true },
      { method: "POST", pattern: new RegExp(`^/api/tasks/${id}/input$`), grant: "approvals.respond", name: "approval.respond", write: true },
      { method: "POST", pattern: new RegExp(`^/api/tasks/${id}/cancel$`), grant: "tasks.cancel", name: "task.cancel", write: true },
    ];
    const rule = rules.find((r) => r.method === req.method && r.pattern.test(path));
    if (!rule) { audit({ at: new Date().toISOString(), actor: hash(found.key).slice(0, 16), operation: "route", outcome: "denied" }); return reply.code(404).send({ error: "not found" }); }
    if (!opts.upstreamCapabilities.includes(rule.grant)) return reply.code(403).send({ error: "gateway operation grant unavailable" });
    const now = Date.now();
    if (now - found.session.windowAt >= 60_000) { found.session.windowAt = now; found.session.readCount = 0; found.session.writeCount = 0; }
    if (rule.write ? ++found.session.writeCount > 12 : ++found.session.readCount > 120) return reply.code(429).header("retry-after", "60").send({ error: "rate limited" });
    if (rule.write && req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json") return reply.code(415).send({ error: "application/json required" });
    const lease = limiter.get(found.key) ?? { streams: 0 };
    if (rule.stream && lease.streams >= 2) return reply.code(429).send({ error: "stream limit" });
    if (rule.stream) lease.streams++;
    limiter.set(found.key, lease);
    audit({ at: new Date().toISOString(), actor: hash(found.key).slice(0, 16), operation: rule.name, outcome: "started" });
    const controller = new AbortController();
    reply.raw.on("close", () => controller.abort());
    let upstream: Response;
    let requestBody: unknown = req.body ?? {};
    if (rule.name === "task.create") {
      if (!requestBody || typeof requestBody !== "object" || Array.isArray(requestBody)) return reply.code(400).send({ error: "invalid task request" });
      const body = { ...(requestBody as Record<string, unknown>) };
      const allowed = new Set(["goal", "constraints", "profile", "repoPath", "repo", "propose", "idempotencyKey"]);
      if (Object.keys(body).some((key) => !allowed.has(key))) return reply.code(403).send({ error: "task option not exposed by gateway" });
      if (typeof body.repoPath === "string") {
        const alias = Object.entries(opts.repositories).find(([, path]) => path === body.repoPath)?.[0];
        if (!alias) return reply.code(403).send({ error: "repository not exposed by gateway" });
        delete body.repoPath; body.repo = alias;
      }
      if (typeof body.repo === "string" && !Object.hasOwn(opts.repositories, body.repo)) return reply.code(403).send({ error: "repository not exposed by gateway" });
      if (body.repo === undefined && Object.keys(opts.repositories).length === 1) body.repo = Object.keys(opts.repositories)[0];
      if (body.idempotencyKey === undefined) body.idempotencyKey = `gw-create-${randomUUID()}`;
      requestBody = body;
    }
    if (rule.name === "task.start") {
      const key = `${found.key}:${path.split("/")[3]}`;
      const body = requestBody && typeof requestBody === "object" && !Array.isArray(requestBody) ? requestBody as Record<string, unknown> : {};
      if (Object.keys(body).some((field) => !["assistantId", "compositionDigest", "idempotencyKey"].includes(field))) return reply.code(403).send({ error: "start option not exposed by gateway" });
      const confirm = { ...(typeof body.assistantId === "string" ? { assistantId: body.assistantId } : {}), ...(typeof body.compositionDigest === "string" ? { compositionDigest: body.compositionDigest } : {}) };
      requestBody = { idempotencyKey: startKeys.get(key) ?? `gw-start-${randomUUID()}`, ...(Object.keys(confirm).length ? { confirm } : {}) };
      startKeys.set(key, (requestBody as { idempotencyKey: string }).idempotencyKey);
    }
    try {
      upstream = await fetch(`${upstreamUrl.origin}${url.pathname}${url.search}`, {
        method: req.method,
        headers: { authorization: `Bearer ${opts.upstreamToken}`, ...(req.headers["content-type"] ? { "content-type": req.headers["content-type"] } : {}), ...(req.headers.accept ? { accept: req.headers.accept } : {}) },
        ...(rule.write ? { body: JSON.stringify(requestBody) } : {}),
        redirect: "error", signal: controller.signal,
      });
    } catch {
      if (rule.stream) lease.streams = Math.max(0, lease.streams - 1);
      audit({ at: new Date().toISOString(), actor: hash(found.key).slice(0, 16), operation: rule.name, outcome: "plane_unavailable" });
      return reply.code(502).send({ error: "Plane unavailable" });
    }
    if (rule.stream && upstream.body) {
      audit({ at: new Date().toISOString(), actor: hash(found.key).slice(0, 16), operation: rule.name, outcome: `http_${upstream.status}` });
      // `hijack()` bypasses Fastify's normal header serializer, so repeat the exact CORS
      // headers here. Without this, credentialed browser EventSource fails even though JSON
      // requests pass the same-origin/CORS hook.
      reply.hijack(); reply.raw.writeHead(upstream.status, { "content-type": "text/event-stream", "cache-control": "no-store", "connection": "keep-alive", "x-accel-buffering": "no", "access-control-allow-origin": appUrl.origin, "access-control-allow-credentials": "true", "vary": "Origin", ...(upstream.headers.get("x-control-plane-api-version") ? { "x-control-plane-api-version": upstream.headers.get("x-control-plane-api-version")! } : {}) });
      const reader = upstream.body.getReader();
      try { while (true) { const { done, value } = await reader.read(); if (done) break; if (!reply.raw.write(value)) await new Promise<void>((resolve) => reply.raw.once("drain", resolve)); } }
      finally { lease.streams = Math.max(0, lease.streams - 1); reply.raw.end(); }
      return;
    }
    const contentType = upstream.headers.get("content-type");
    audit({ at: new Date().toISOString(), actor: hash(found.key).slice(0, 16), operation: rule.name, outcome: `http_${upstream.status}` });
    if (contentType) reply.header("content-type", contentType);
    const responseBody = Buffer.from(await upstream.arrayBuffer());
    if (rule.name === "task.start" && upstream.ok) startKeys.delete(`${found.key}:${path.split("/")[3]}`);
    return reply.code(upstream.status).send(responseBody);
  } });
  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: "not found" }));
  return { app, oidc };
}
