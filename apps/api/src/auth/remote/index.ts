import { realpathSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { CONTROL_PLANE_API_VERSION, capabilityGranted, registerSecret } from "@agent-plane/core";
import {
  PublicMissionAdmission, publicMissionError, publicMissionRead, validPublicMissionBody,
  type PublicMissionRead,
} from "@agent-plane/core/public-mission-reads";
import { OidcClient, ownerPinMatches } from "@agent-plane/oidc";
import type { Db } from "../../db/index.js";
import { REMOTE_CALLBACK_PATH, readPrivateFile, type PublicRemoteAuthConfig, type RemoteAuthConfig } from "./config.js";
import { checkProxyContract } from "./proxy.js";
import { listenUnix } from "./unix-listener.js";
import { isApiRequest } from "../request-target.js";
import { principalOf, RemoteSessionStore, sha256, type RemoteSessionRow } from "./store.js";

/**
 * B2: authenticated remote mode for the one-origin private Web link (docs/adr/remote-auth-design.md
 * stage 2 + "B2 amendments"). One process, two loopback listeners (D-B): the local listener keeps
 * bootstrap, the bearer CLI and local cookies exactly as before; this module owns the second,
 * remote-only listener (the Tailscale Serve target), which accepts only remote sessions minted by
 * an OIDC login that matched the exact (iss, sub) owner pin (D-A). Nothing on the remote listener
 * accepts a local bearer, a local cookie or a bootstrap token, and nothing on the local listener
 * mints or accepts a remote session.
 */

export const REMOTE_SESSION_COOKIE = "__Host-acp_remote_session";
export const REMOTE_LOGIN_COOKIE = "__Host-acp_login";
const LOCAL_SESSION_COOKIE = "__Host-acp_session";
/** Route rule for the session routes themselves: any authenticated caller, no capability. */
export const REMOTE_SESSION_RULE = "auth.session";
const LOGIN_TTL_MS = 5 * 60_000;
const MINUTE = 60_000;

const remoteRequests = new WeakMap<IncomingMessage, RemoteAuth>();
const clientAddresses = new WeakMap<IncomingMessage, string>();
/** True only for a request that arrived on the remote listener. Set before Fastify routes it. */
export const isRemoteRequest = (raw: IncomingMessage) => remoteRequests.has(raw);

declare module "fastify" {
  interface FastifyInstance {
    listenRemote?: () => Promise<{ port: number }>;
    listenPublicRemote?: () => Promise<void>;
  }
  interface FastifyRequest { remoteSession?: RemoteSessionRow }
}

/** Boot-selected workspace directory identity. Never the YAML label. */
export const workspaceIdOf = (dir: string) => sha256(realpathSync(dir)).slice(0, 32);

function cookieValues(req: FastifyRequest, name: string): string[] {
  const header = req.headers.cookie;
  if (!header) return [];
  return header.split(";").map((x) => x.trim()).filter((x) => x.startsWith(`${name}=`)).map((x) => x.slice(name.length + 1));
}

class Windows {
  private readonly hits = new Map<string, { start: number; count: number }>();
  constructor(private readonly now: () => Date) {}
  /** Fixed one-minute windows. Counts rejected attempts too. */
  hit(key: string, limit: number): { ok: true } | { ok: false; retryAfter: number } {
    const now = this.now().getTime(); const start = now - (now % MINUTE);
    const cur = this.hits.get(key);
    const entry = cur && cur.start === start ? cur : { start, count: 0 };
    entry.count += 1; this.hits.set(key, entry);
    if (this.hits.size > 10_000) for (const [k, v] of this.hits) if (v.start < start) this.hits.delete(k);
    return entry.count > limit ? { ok: false, retryAfter: Math.max(1, Math.ceil((start + MINUTE - now) / 1000)) } : { ok: true };
  }
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const PUBLIC_AUTH_ROUTES = new Set([
  "GET /api/auth/login", "GET /api/auth/callback", "GET /api/auth/session",
  "POST /api/auth/activity", "POST /api/auth/logout", "GET /api/workspace",
]);
const CALLBACK_QUERY = new Set(["state", "code", "error", "error_description", "error_uri", "scope", "authuser", "prompt", "hd", "iss"]);

function publicRouteAccepted(req: FastifyRequest, read?: PublicMissionRead): boolean {
  const [path, query] = (req.raw.url ?? "").split(/\?(.*)/s);
  const method = req.method === "OPTIONS" ? req.headers["access-control-request-method"] : req.method;
  if (read) {
    if (method !== "GET" || query !== undefined || req.raw.httpVersion !== "1.1") return false;
    if (req.headers["x-csrf-token"] !== undefined || req.headers["access-control-request-headers"] !== undefined) return false;
    if (req.method === "OPTIONS" ? req.headers.cookie !== undefined : req.headers["access-control-request-method"] !== undefined) return false;
  } else if (!PUBLIC_AUTH_ROUTES.has(`${method} ${path}`)) return false;
  if (req.method === "OPTIONS") {
    const requested = req.headers["access-control-request-headers"];
    if (path === "/api/auth/login" || path === REMOTE_CALLBACK_PATH
      || req.headers.cookie !== undefined || req.headers["x-csrf-token"] !== undefined
      || (method === "POST" ? requested?.toLowerCase() !== "x-csrf-token" : requested !== undefined)) return false;
  }
  if (query !== undefined) {
    if (req.method !== "GET" || path !== REMOTE_CALLBACK_PATH || !query || /%(?![0-9a-f]{2})/i.test(query)) return false;
    const seen = new Set<string>();
    for (const [name] of new URLSearchParams(query)) {
      if (!CALLBACK_QUERY.has(name) || seen.has(name)) return false;
      seen.add(name);
    }
    if (!seen.has("state") || seen.has("code") === seen.has("error")) return false;
  }
  const cookies = req.headers.cookie;
  if (cookies !== undefined) {
    const seen = new Set<string>();
    for (const part of cookies.split(";")) {
      const [name, value, extra] = part.trim().split("=");
      if ((name !== REMOTE_SESSION_COOKIE && name !== REMOTE_LOGIN_COOKIE) || !value || extra !== undefined || seen.has(name)) return false;
      seen.add(name);
    }
  }
  return true;
}

export interface RemoteAuth {
  publicListener: boolean;
  login(req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply>;
  callback(req: FastifyRequest<{ Querystring: Record<string, unknown> }>, reply: FastifyReply): Promise<FastifyReply>;
  activity(req: FastifyRequest, reply: FastifyReply): FastifyReply;
  logout(req: FastifyRequest, reply: FastifyReply): FastifyReply;
  /** The whole remote onRequest decision. Returns the reply when it answered, undefined to continue. */
  onRequest(req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | undefined>;
  /** `GET /api/auth/session` on the remote listener (the route itself is shared, see auth/index.ts). */
  describe(req: FastifyRequest, reply: FastifyReply): FastifyReply;
}

export function registerRemoteAuth(app: FastifyInstance, deps: {
  config: { dir: string; api: { remote?: RemoteAuthConfig; publicRemote?: PublicRemoteAuthConfig } };
  db: Db;
  now: () => Date;
}): void {
  const { config, db, now } = deps;
  const revokedAtBoot = RemoteSessionStore.revokeOnBoot(db, now());
  const { remote, publicRemote } = config.api;
  if (!remote && !publicRemote) return;
  app.log.info({ event: "remote_auth", action: "boot", revokedAtBoot }, "remote auth: previous remote sessions revoked");
  if (remote) createRemoteAuth(app, db, now, config.dir, remote);
  if (publicRemote) createRemoteAuth(app, db, now, config.dir, publicRemote);

  app.addHook("onSend", async (req, reply, payload) => {
    const remote = remoteAuthFor(req.raw);
    if (!remote) return;
    reply.header("x-frame-options", "DENY").header("referrer-policy", "no-referrer").header("x-content-type-options", "nosniff");
    if (isApiRequest(req) && !reply.hasHeader("cache-control")) reply.header("cache-control", "no-store");
    const read = remote.publicListener && publicMissionRead((req.raw.url ?? "").split("?")[0]!);
    if (!read || (req.method === "OPTIONS" && reply.statusCode === 204)) return;
    // Replace internal errors, and refuse any accidental widening of a successful projection.
    if (reply.statusCode === 200 && typeof payload === "string") {
      try {
        if (validPublicMissionBody(read, JSON.parse(payload))) return;
      } catch { /* Report a generic contract failure below. */ }
    }
    const status = [400, 401, 403, 404, 429].includes(reply.statusCode) ? reply.statusCode : 500;
    reply.code(status).type("application/json; charset=utf-8");
    return JSON.stringify(publicMissionError(status));
  });

  const publicRoute = { config: { auth: null, listener: "remote" as const }, logLevel: "silent" as const };
  const sessionRule = { config: { auth: { require: REMOTE_SESSION_RULE }, listener: "remote" as const } };
  app.get("/api/auth/login", publicRoute, (req, reply) => remoteAuthFor(req.raw)!.login(req, reply));
  app.get<{ Querystring: Record<string, unknown> }>(REMOTE_CALLBACK_PATH, publicRoute, (req, reply) => remoteAuthFor(req.raw)!.callback(req, reply));
  app.post("/api/auth/activity", sessionRule, (req, reply) => remoteAuthFor(req.raw)!.activity(req, reply));
  app.post("/api/auth/logout", sessionRule, (req, reply) => remoteAuthFor(req.raw)!.logout(req, reply));
  app.options("/api/*", sessionRule, (_req, reply) => reply.code(404).send({ error: "not found" }));
}

export const remoteAuthFor = (raw: IncomingMessage) => remoteRequests.get(raw);

function createRemoteAuth(app: FastifyInstance, db: Db, now: () => Date, dir: string, cfg: RemoteAuthConfig | PublicRemoteAuthConfig): void {
  const publicListener = !("port" in cfg);
  const workspaceId = workspaceIdOf(dir);
  const audience = publicListener ? `public:${sha256(`${workspaceId}\n${cfg.canonicalOrigin}`)}` : "private";
  const owner = cfg.identity.owner;
  const principal = principalOf(owner.issuer, owner.subject);
  const kid = `r_${(audience === "private" ? principal : sha256(`${audience}\n${principal}`)).slice(0, 12)}`;
  const store = new RemoteSessionStore(db, { workspaceId, principal, audience, idleMs: cfg.session.idleTtlSeconds * 1000, absoluteMs: cfg.session.absoluteTtlSeconds * 1000, now });
  const clientSecret = () => { const v = readPrivateFile(cfg.identity.clientSecretFile).trim(); registerSecret(v); return v; };
  const oidc = new OidcClient({ issuer: cfg.identity.issuer, clientId: cfg.identity.clientId, clientSecret, redirectUri: `${cfg.canonicalOrigin}${REMOTE_CALLBACK_PATH}`, now });
  const windows = new Windows(now);
  const missionAdmission = publicListener ? new PublicMissionAdmission() : undefined;
  /** CSRF tokens in protected memory for delivery by GET /api/auth/session; the DB holds only their hash. */
  const csrfTokens = new Map<string, string>();
  const streams = new Map<string, Set<ServerResponse>>();
  let streamTotal = 0;
  const audit = (action: string, outcome: string, extra: Record<string, unknown> = {}) =>
    app.log.info({ event: "remote_auth", action, outcome, principal: principal.slice(0, 12), ...extra }, "remote auth");

  const closeStreams = (sessionId?: string) => {
    for (const [id, set] of streams) {
      if (sessionId && id !== sessionId) continue;
      for (const res of set) res.end();
    }
  };
  // Streams close at the earlier idle/absolute deadline and immediately on revocation (below).
  const sweep = setInterval(() => { for (const id of streams.keys()) if (!store.byId(id).ok) closeStreams(id); }, 1000);
  sweep.unref();
  let server: Server | undefined;
  let cleanupSocket: (() => void) | undefined;
  let starting: Promise<Server> | undefined;
  let closing = false;
  const shutdown = new AbortController();
  app.addHook("onClose", async () => {
    closing = true;
    shutdown.abort(new Error("remote listener is closing"));
    clearInterval(sweep);
    // Discovery checks closing again before it binds. Wait only for an actual bind.
    if (server) {
      await starting?.catch(() => undefined);
      const listener = server;
      if (!listener) return;
      server = undefined;
      await new Promise<void>((resolve) => {
        listener.close(() => resolve());
        listener.closeAllConnections();
      });
      cleanupSocket?.();
    }
  });

  const startServer = async (bind: (listener: Server) => Promise<void | (() => void)>): Promise<Server> => {
    if (closing) throw new Error("remote listener is closing");
    if (starting) return starting;
    if (server) return server;
    starting = (async () => {
      await oidc.ready();
      if (closing) throw new Error("remote listener is closing");
      let ready = false;
      const listener = createServer(publicListener ? {
        maxHeaderSize: 16 * 1024, headersTimeout: 10_000, requestTimeout: 10_000, connectionsCheckingInterval: 1000,
      } : {}, (req, res) => {
        if (publicListener && (!ready || closing)) { req.socket.destroy(); return; }
        if (publicListener) res.shouldKeepAlive = false;
        remoteRequests.set(req, auth);
        app.routing(req, res);
      });
      if (publicListener) {
        listener.maxHeadersCount = 0;
        listener.maxConnections = 64;
      }
      server = listener;
      try {
        cleanupSocket = (await bind(listener)) ?? undefined;
      } catch (error) {
        server = undefined;
        throw error;
      }
      if (closing) throw new Error("remote listener is closing");
      ready = true;
      return listener;
    })();
    try {
      return await starting;
    } finally {
      starting = undefined;
    }
  };

  if ("port" in cfg) {
    app.decorate("listenRemote", async () => {
      const listener = await startServer((s) => new Promise<void>((resolve, reject) => {
        const onListening = () => { s.off("error", onError); resolve(); };
        const onError = (error: Error) => { s.off("listening", onListening); reject(error); };
        s.once("error", onError);
        s.listen(cfg.port, "127.0.0.1", onListening);
      }));
      const port = (listener.address() as { port: number }).port;
      app.log.info({ event: "remote_auth", action: "listen", port }, "remote listener ready (loopback; Tailscale Serve target)");
      return { port };
    });
  } else {
    app.decorate("listenPublicRemote", async () => {
      await startServer((s) => listenUnix(s, cfg.transport, shutdown.signal));
      app.log.info({ event: "remote_auth", action: "listen" }, "public remote listener ready (Unix socket)");
    });
  }

  const unauthenticated = (reply: FastifyReply) => reply.code(401).header("X-Control-Plane-Api-Version", CONTROL_PLANE_API_VERSION)
    .send({ error: "unauthenticated", mode: "remote", login: "/api/auth/login" });
  const tooMany = (reply: FastifyReply, retryAfter: number) => reply.code(429).header("retry-after", String(retryAfter)).send({ error: "rate limited" });
  const page = (reply: FastifyReply, status: number, title: string, body: string) => reply.code(status)
    .header("content-type", "text/html; charset=utf-8").header("cache-control", "no-store").header("referrer-policy", "no-referrer")
    .header("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'")
    .header("set-cookie", `${REMOTE_LOGIN_COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`)
    .send(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escapeHtml(title)}</title><body style="font-family:system-ui;max-width:32rem;margin:3rem auto;padding:0 1rem"><h1>${escapeHtml(title)}</h1>${body}<p><a href="${escapeHtml(cfg.webOrigin)}/">Back to Agentic OS</a></p></body>`);

  /** Persistent login budget (survives restart). Store failure fails closed. */
  const loginBudget = (req: FastifyRequest, reply: FastifyReply): FastifyReply | undefined => {
    try {
      const addr = clientAddresses.get(req.raw) ?? "unknown";
      const a = store.countAttempt(`login:addr:${sha256(addr)}`, MINUTE);
      const i = store.countAttempt("login:instance", MINUTE);
      if (a.count > cfg.limits.loginPerMinutePerAddress || i.count > cfg.limits.loginPerMinuteInstance) {
        audit("login", "rate_limited");
        return tooMany(reply, Math.max(a.retryAfterSeconds, i.retryAfterSeconds));
      }
      return undefined;
    } catch {
      audit("login", "limiter_unavailable");
      return reply.code(503).send({ error: "sign-in unavailable" });
    }
  };

  // ---- public login routes (remote listener only) ----

  const login: RemoteAuth["login"] = async (req, reply) => {
    const limited = loginBudget(req, reply); if (limited) return limited;
    store.pruneLogins();
    if (store.pendingLogins() >= cfg.limits.pendingLogins) { audit("login", "pending_cap"); return tooMany(reply, 60); }
    // Re-login rotates: a same-origin click still carries the Strict session cookie, whose session the callback revokes.
    const held = cookieValues(req, REMOTE_SESSION_COOKIE);
    const current = held.length === 1 ? store.byHandle(held[0]!) : undefined;
    const t = store.beginLogin(LOGIN_TTL_MS, current?.ok ? current.row.id : null);
    for (const v of [t.state, t.browserSecret, t.nonce, t.verifier]) registerSecret(v);
    let location: string;
    try { location = await oidc.authorizationUrl({ state: t.state, nonce: t.nonce, codeVerifier: t.verifier }); }
    catch { store.consumeLogin(t.state, t.browserSecret); audit("login", "idp_unavailable"); return page(reply, 503, "Sign-in unavailable", "<p>The identity provider could not be reached. Nothing else signs you in; try again later.</p>"); }
    audit("login", "started");
    return reply.code(303).header("location", location).header("cache-control", "no-store").header("referrer-policy", "no-referrer")
      .header("set-cookie", `${REMOTE_LOGIN_COOKIE}=${t.state}.${t.browserSecret}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${LOGIN_TTL_MS / 1000}`).send();
  };

  const callback: RemoteAuth["callback"] = async (req, reply) => {
    const limited = loginBudget(req, reply); if (limited) return limited;
    const q = req.query ?? {};
    const str = (k: string) => (typeof q[k] === "string" ? q[k] : undefined);
    const state = str("state"); const code = str("code");
    if (code) registerSecret(code);
    const cookies = cookieValues(req, REMOTE_LOGIN_COOKIE);
    const [cookieState, browserSecret] = cookies.length === 1 ? cookies[0]!.split(".") : [];
    if (!state || !cookieState || !browserSecret || cookieState !== state) { audit("callback", "no_transaction"); return page(reply, 400, "Sign-in expired", "<p>This sign-in is not valid in this browser. Start again.</p>"); }
    const tx = store.consumeLogin(state, browserSecret);
    if (!tx) { audit("callback", "transaction_invalid"); return page(reply, 400, "Sign-in expired", "<p>This sign-in is not valid in this browser. Start again.</p>"); }
    if (q.error !== undefined || !code) { audit("callback", "idp_denied"); return page(reply, 403, "Sign-in cancelled", "<p>Nothing was granted.</p>"); }
    let claims: { iss?: unknown; sub?: unknown };
    try { claims = await oidc.verifyCallback({ code, codeVerifier: tx.code_verifier, nonce: tx.nonce }); }
    catch { audit("callback", "token_invalid"); return page(reply, 403, "Sign-in failed", "<p>The identity provider's answer could not be verified. Nothing was granted.</p>"); }
    // D-A: exact (iss, sub). Email, domain or name never authorize.
    if (!ownerPinMatches(claims, owner)) { audit("callback", "not_owner"); return page(reply, 403, "Not allowed", "<p>This account is not the owner of this Agentic OS. Nothing was granted.</p>"); }
    if (tx.replaces_session_id && store.revoke(tx.replaces_session_id, "relogin")) { csrfTokens.delete(tx.replaces_session_id); closeStreams(tx.replaces_session_id); }
    const s = store.mint();
    registerSecret(s.handle); registerSecret(s.csrf);
    csrfTokens.set(s.id, s.csrf);
    audit("callback", "owner", { session: s.id });
    return reply.code(303).header("location", `${cfg.webOrigin}/`).header("cache-control", "no-store").header("referrer-policy", "no-referrer")
      .header("set-cookie", [
        `${REMOTE_SESSION_COOKIE}=${s.handle}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${cfg.session.absoluteTtlSeconds}`,
        `${REMOTE_LOGIN_COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`,
      ]).send();
  };

  // ---- session routes (remote listener, any live remote session) ----

  const describe = (row: RemoteSessionRow, idleExpiresAt: number) => ({
    mode: "remote", principal: row.principal.slice(0, 12), grants: cfg.grants, csrfToken: csrfTokens.get(row.id) ?? null,
    expiresAt: new Date(row.absolute_expires_at).toISOString(), idleExpiresAt: new Date(idleExpiresAt).toISOString(), idleTtlSeconds: cfg.session.idleTtlSeconds,
  });
  const describeSession = (req: FastifyRequest, reply: FastifyReply) => {
    const c = store.byId(req.remoteSession!.id);
    if (!c.ok) return unauthenticated(reply);
    return reply.header("cache-control", "no-store").send(describe(c.row, c.idleExpiresAt));
  };
  // An explicit operator interaction: the onRequest gate already checked Origin + CSRF and moved idle time.
  const activity: RemoteAuth["activity"] = (req, reply) => {
    const c = store.byId(req.remoteSession!.id);
    if (!c.ok) return unauthenticated(reply);
    return reply.send({ idleExpiresAt: new Date(c.idleExpiresAt).toISOString() });
  };
  const logout: RemoteAuth["logout"] = (req, reply) => {
    const id = req.remoteSession!.id;
    store.revoke(id, "logout"); csrfTokens.delete(id); closeStreams(id);
    audit("logout", "ok", { session: id });
    return reply.code(204).header("set-cookie", `${REMOTE_SESSION_COOKIE}=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0`).send();
  };

  // ---- operator recovery (local listener only, local credential with commands.write) ----

  app.post("port" in cfg ? "/api/auth/remote/revoke-all" : "/api/auth/public-remote/revoke-all", { config: { auth: { require: "commands.write" }, listener: "local" as const } }, async (_req, reply) => {
    const revoked = store.revokeAll(); csrfTokens.clear(); closeStreams();
    audit("revoke_all", "ok", { revoked });
    return reply.send({ revoked });
  });

  // ---- the gate ----

  const onRequest = async (req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | undefined> => {
    const contract = checkProxyContract(req.raw, cfg);
    if (!contract.ok) {
      app.log.warn({ event: "remote_auth", action: "proxy", outcome: "rejected", reason: contract.reason }, "remote request outside the proxy contract");
      return reply.code(403).header("cache-control", "no-store").send({ error: "forbidden" });
    }
    const read = publicListener ? publicMissionRead((req.raw.url ?? "").split("?")[0]!) : undefined;
    if (publicListener && !publicRouteAccepted(req, read)) {
      return reply.code(404).send({ error: "not found" });
    }
    clientAddresses.set(req.raw, contract.clientAddress);
    const requestOrigin = req.headers.origin;
    if (requestOrigin === cfg.webOrigin) {
      reply.header("access-control-allow-origin", cfg.webOrigin)
        .header("access-control-allow-credentials", "true")
        .header("vary", "Origin");
    } else if (requestOrigin !== undefined) {
      reply.header("vary", "Origin");
    }
    if (read) {
      const retry = missionAdmission!.admit(now().getTime(), contract.clientAddress);
      if (retry !== undefined) return tooMany(reply, retry);
    }
    // C1: the matched route decides (find-my-way decodes `/%61pi/…` to `/api/…`); unmatched targets
    // that could read as /api/ are gated too, before the 404.
    if (!isApiRequest(req)) return undefined; // the SPA shell and its assets carry no data
    const path = req.routeOptions.url ?? req.url.split("?")[0]!;
    const routeCfg = req.routeOptions.config as { auth?: null | { require: string }; listener?: "local" | "remote" } | undefined;
    if (routeCfg?.listener === "local" || (routeCfg?.auth === null && routeCfg.listener !== "remote")) return reply.code(404).send({ error: "not found" });
    if (read && req.method !== "OPTIONS" && (path !== read.template || routeCfg?.auth?.require !== read.grant)) {
      return reply.code(404).send({ error: "not found" });
    }
    if (routeCfg?.auth === null) return undefined; // login + callback: their own transaction checks and budget

    if (req.method === "OPTIONS") {
      if (req.headers.origin !== cfg.webOrigin) return reply.code(403).send({ error: "origin rejected" });
      if (read) return reply.code(204)
        .header("access-control-allow-methods", "GET")
        .header("access-control-max-age", "600")
        .header("vary", "Origin, Access-Control-Request-Method, Access-Control-Request-Headers")
        .send();
      const method = req.headers["access-control-request-method"]?.toUpperCase();
      if (!method || !["GET", "HEAD", "POST"].includes(method)) return reply.code(403).send({ error: "method rejected" });
      const requestedHeaders = (req.headers["access-control-request-headers"] ?? "").split(",").map((header) => header.trim().toLowerCase()).filter(Boolean);
      const allowedHeaders = new Set(["content-type", "x-csrf-token", "last-event-id"]);
      if (requestedHeaders.some((header) => !allowedHeaders.has(header))) return reply.code(403).send({ error: "header rejected" });
      return reply.code(204)
        .header("access-control-allow-methods", "GET, HEAD, POST, OPTIONS")
        .header("access-control-allow-headers", "content-type, x-csrf-token, last-event-id")
        .header("access-control-max-age", "600")
        .header("vary", "Origin, Access-Control-Request-Method, Access-Control-Request-Headers")
        .send();
    }

    // Origin before anything else: a hostile Origin is never overridden by Fetch Metadata.
    const origin = req.headers.origin;
    const unsafe = !SAFE_METHODS.has(req.method);
    const rawPath = (req.raw.url ?? "/").split("?")[0]!;
    const sameSiteMarkdownNavigation = req.method === "GET"
      && /^\/api\/tasks\/[A-Za-z0-9_-]{1,128}\/files\/(progress|handoff)\.md$/.test(rawPath)
      && origin === undefined
      && req.headers["sec-fetch-site"] === "same-site"
      && req.headers["sec-fetch-mode"] === "navigate"
      && req.headers["sec-fetch-dest"] === "document";
    if (origin !== undefined ? origin !== cfg.webOrigin : (unsafe || (req.headers["sec-fetch-site"] !== "same-origin" && !sameSiteMarkdownNavigation))) {
      return reply.code(403).send({ error: "cross-origin" });
    }
    // Only the remote session cookie authenticates here: never a bearer, never a local cookie.
    if (req.headers.authorization !== undefined || cookieValues(req, LOCAL_SESSION_COOKIE).length) return unauthenticated(reply);
    const handles = cookieValues(req, REMOTE_SESSION_COOKIE);
    if (handles.length !== 1) return unauthenticated(reply);
    const check = store.byHandle(handles[0]!);
    if (!check.ok) return unauthenticated(reply);
    const row = check.row;
    const rule = routeCfg?.auth;
    if (rule === undefined) return undefined; // unknown /api path: the 404 handler answers an authenticated caller
    if (rule.require !== REMOTE_SESSION_RULE && !(publicListener ? cfg.grants.includes(rule.require) : capabilityGranted(cfg.grants, rule.require))) return reply.code(403).send({ error: `${rule.require} required` });
    if (unsafe) {
      const token = req.headers["x-csrf-token"];
      if (typeof token !== "string" || !store.csrfMatches(row, token)) return reply.code(403).send({ error: "csrf" });
      if (rule.require !== REMOTE_SESSION_RULE) for (const [key, limit] of [[`cmd:p:${row.principal}`, cfg.limits.commandsPerMinutePerPrincipal], ["cmd:instance", cfg.limits.commandsPerMinuteInstance]] as const) {
        const r = windows.hit(key, limit); if (!r.ok) return tooMany(reply, r.retryAfter);
      }
      if (rule.require === "tasks.start" || /\/(start|run-now|parallel)$/.test(path)) {
        const r = windows.hit(`start:p:${row.principal}`, cfg.limits.startsPerMinute); if (!r.ok) return tooMany(reply, r.retryAfter);
      }
      store.touch(row.id);
    } else {
      const r = windows.hit(`read:s:${row.id}`, cfg.limits.readsPerMinutePerSession); if (!r.ok) return tooMany(reply, r.retryAfter);
    }
    if (rule.require === "events.stream") {
      const r = windows.hit(`stream:s:${row.id}`, cfg.limits.streamOpensPerMinutePerSession); if (!r.ok) return tooMany(reply, r.retryAfter);
      const set = streams.get(row.id) ?? new Set<ServerResponse>();
      if (set.size >= cfg.limits.activeStreamsPerSession || streamTotal >= cfg.limits.activeStreamsInstance) return tooMany(reply, 5);
      set.add(reply.raw); streams.set(row.id, set); streamTotal += 1;
      reply.raw.once("close", () => { set.delete(reply.raw); streamTotal -= 1; if (!set.size) streams.delete(row.id); });
    }
    req.remoteSession = row;
    req.cred = { kind: "remote", capabilities: [...cfg.grants], kid };
    return undefined;
  };
  const auth: RemoteAuth = { publicListener, onRequest, describe: describeSession, login, callback, activity, logout };
}
