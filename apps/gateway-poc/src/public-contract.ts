import type { IncomingMessage, OutgoingHttpHeaders } from "node:http";
import { isIP } from "node:net";
import { publicMissionRead, type PublicMissionRead } from "@agent-plane/core/public-mission-reads";

export const CALLBACK = "/api/auth/callback";
const LOGIN = "/api/auth/login";
const LOGOUT = "/api/auth/logout";
const LOGIN_COOKIE = "__Host-acp_login";
const SESSION_COOKIE = "__Host-acp_remote_session";
const TOKEN = /^[A-Za-z0-9_-]{1,256}$/;
const LOGIN_TOKEN = /^[A-Za-z0-9_-]{1,256}\.[A-Za-z0-9_-]{1,256}$/;

const METHODS = new Map([
  [LOGIN, "GET"], [CALLBACK, "GET"], ["/api/auth/session", "GET"],
  ["/api/auth/activity", "POST"], [LOGOUT, "POST"], ["/api/workspace", "GET"],
]);
const CALLBACK_FIELDS = new Set([
  "state", "code", "error", "error_description", "error_uri", "scope", "authuser", "prompt", "hd", "iss",
]);
const FETCH_METADATA = {
  "sec-fetch-site": /^(same-origin|same-site|cross-site|none)$/,
  "sec-fetch-mode": /^(navigate|cors|no-cors|same-origin)$/,
  "sec-fetch-dest": /^(document|empty)$/,
};

export interface PublicHttpConfig {
  api: URL;
  web: URL;
  authorize: URL;
  clientId: string;
}

interface PublicRequest {
  method: string;
  path: string;
  target: string;
  origin?: string;
  preflightMethod?: string;
  read?: PublicMissionRead;
  address: string;
  sessionCandidate?: string;
  headers: Record<string, string>;
}

function singleHeaders(raw: string[], repeatedName?: string): Map<string, string> | undefined {
  const headers = new Map<string, string>();
  for (let i = 0; i < raw.length; i += 2) {
    const name = raw[i]!.toLowerCase();
    const value = raw[i + 1]!;
    if (/[^\x20-\x7e]/.test(value)) return undefined;
    if (name === repeatedName) continue;
    if (headers.has(name)) return undefined;
    headers.set(name, value);
  }
  return headers;
}

function formFields(query: string, allowed: Set<string>): Map<string, string> | undefined {
  const fields = new Map<string, string>();
  for (const pair of query.split("&")) {
    const separator = pair.indexOf("=");
    const name = pair.slice(0, separator);
    if (separator < 1 || !allowed.has(name) || fields.has(name)) return undefined;
    let value: string;
    try { value = decodeURIComponent(pair.slice(separator + 1).replaceAll("+", " ")); }
    catch { return undefined; }
    if (!value || /\p{Cc}/u.test(value)) return undefined;
    fields.set(name, value);
  }
  return fields;
}

function validCookies(value: string): boolean {
  const seen = new Set<string>();
  return value.split(";").every((entry) => {
    const [name, token, extra] = entry.trim().split("=");
    const pattern = name === SESSION_COOKIE ? TOKEN : name === LOGIN_COOKIE ? LOGIN_TOKEN : undefined;
    if (!name || !token || extra !== undefined || !pattern?.test(token) || seen.has(name)) return false;
    seen.add(name);
    return true;
  });
}

export function validateRequest(req: IncomingMessage, cfg: PublicHttpConfig): PublicRequest | number {
  const h = singleHeaders(req.rawHeaders);
  const target = req.url ?? "";
  const method = req.method ?? "";
  if (!h || req.httpVersion !== "1.1" || target.length > 8192 || /[^\x21-\x7e]|[#\\]/.test(target)) return 400;
  if (h.get("host") !== cfg.api.host) return 421;
  if (h.has("transfer-encoding") || h.has("trailer") || h.has("te") || h.has("upgrade")
    || h.has("expect") || h.has("content-type") || h.has("content-encoding") || h.has("proxy-connection")
    || (h.has("connection") && !/^(close|keep-alive)$/i.test(h.get("connection")!))
    || (h.has("content-length") && h.get("content-length") !== "0")) return 400;

  // Only the ingress contract can supply this field. Standard forwarding fields are discarded.
  const address = h.get("x-acp-ingress-client-ip");
  if (!address || address.includes("%") || isIP(address) === 0) return 403;

  const question = target.indexOf("?");
  const path = question < 0 ? target : target.slice(0, question);
  const read = publicMissionRead(path);
  const expected = read ? "GET" : METHODS.get(path);
  if (!expected) return 404;
  const preflight = method === "OPTIONS";
  const navigation = path === LOGIN || path === CALLBACK;
  if (preflight ? (navigation || h.get("access-control-request-method") !== expected) : method !== expected) return 404;

  if (path === CALLBACK) {
    const fields = question < 0 ? undefined : formFields(target.slice(question + 1), CALLBACK_FIELDS);
    if (!fields || !TOKEN.test(fields.get("state") ?? "") || fields.has("code") === fields.has("error")) return 400;
  } else if (question >= 0) return 400;

  const origin = h.get("origin");
  if (origin !== undefined && origin !== cfg.web.origin) return 403;
  const cookie = h.get("cookie");
  const csrf = h.get("x-csrf-token");
  const requestedHeaders = h.get("access-control-request-headers");
  const headers: Record<string, string> = {
    host: cfg.api.host, "x-forwarded-host": cfg.api.host, "x-forwarded-proto": "https", "x-forwarded-for": address,
    connection: "close",
  };
  if (origin) headers.origin = origin;
  if (preflight) {
    if (!origin || cookie !== undefined || csrf !== undefined
      || (expected === "POST" ? requestedHeaders?.toLowerCase() !== "x-csrf-token" : requestedHeaders !== undefined)) return 403;
    headers["access-control-request-method"] = expected;
    if (expected === "POST") headers["access-control-request-headers"] = "x-csrf-token";
  } else {
    if (h.has("access-control-request-method") || requestedHeaders !== undefined) return 400;
    if (cookie !== undefined) {
      if (!validCookies(cookie)) return 400;
      headers.cookie = cookie;
    }
    if (csrf !== undefined) {
      if (method !== "POST" || !TOKEN.test(csrf)) return 400;
      headers["x-csrf-token"] = csrf;
    }
  }
  for (const [name, pattern] of Object.entries(FETCH_METADATA)) {
    const value = h.get(name);
    if (value === undefined) continue;
    if (!pattern.test(value)) return 400;
    if (!preflight) headers[name] = value;
  }
  if (method === "POST") headers["content-length"] = "0";
  const sessionCandidate = read && cookie ? cookie.split(";").map((part) => part.trim())
    .find((part) => part.startsWith(`${SESSION_COOKIE}=`))?.slice(SESSION_COOKIE.length + 1) : undefined;
  return { method, path, target, origin, preflightMethod: preflight ? expected : undefined, headers, read, address, sessionCandidate };
}

const AUTHORIZE_FIELDS = new Set([
  "response_type", "client_id", "redirect_uri", "scope", "state", "nonce", "code_challenge", "code_challenge_method", "prompt",
]);
function validLocation(location: string, path: string, cfg: PublicHttpConfig): boolean {
  if (path === CALLBACK) return location === `${cfg.web.origin}/`;
  if (path !== LOGIN || !location.startsWith(`${cfg.authorize.href}?`) || /[#\\\s]/.test(location)) return false;
  const fields = formFields(location.slice(cfg.authorize.href.length + 1), AUTHORIZE_FIELDS);
  return fields !== undefined && fields.size === AUTHORIZE_FIELDS.size
    && fields.get("client_id") === cfg.clientId && fields.get("redirect_uri") === `${cfg.api.origin}${CALLBACK}`
    && fields.get("response_type") === "code" && fields.get("scope") === "openid"
    && fields.get("prompt") === "select_account" && fields.get("code_challenge_method") === "S256"
    && ["state", "nonce", "code_challenge"].every((name) => TOKEN.test(fields.get(name) ?? ""));
}

function validSetCookies(cookies: string[], path: string, status: number): boolean {
  const seen = new Set<string>();
  for (const cookie of cookies) {
    const fields = /^(__Host-acp_login|__Host-acp_remote_session)=([^;]*); HttpOnly; Secure; SameSite=(Lax|Strict); Path=\/; Max-Age=(0|[1-9][0-9]{0,8})$/.exec(cookie);
    if (!fields) return false;
    const [, name, token, sameSite, maxAge] = fields;
    const clearing = token === "";
    if (!name || seen.has(name) || clearing !== (maxAge === "0")) return false;
    seen.add(name);
    if (name === LOGIN_COOKIE) {
      if (sameSite !== "Lax" || (path !== LOGIN && path !== CALLBACK)) return false;
      if (token && (path !== LOGIN || status !== 303 || maxAge !== "300" || !LOGIN_TOKEN.test(token))) return false;
      if (!token && status < 400 && !(path === CALLBACK && status === 303)) return false;
    } else {
      if (sameSite !== "Strict") return false;
      if (token ? (path !== CALLBACK || status !== 303 || !TOKEN.test(token)) : (path !== LOGOUT || status !== 204)) return false;
    }
  }
  if (status === 303) return path === LOGIN ? seen.size === 1 && seen.has(LOGIN_COOKIE) : seen.size === 2;
  if (status === 204 && path === LOGOUT) return seen.has(SESSION_COOKIE);
  return true;
}

const RESPONSE_HEADERS = new Set([
  "location", "content-type", "content-length", "transfer-encoding", "connection", "date", "cache-control",
  "referrer-policy", "x-frame-options", "x-content-type-options", "content-security-policy", "retry-after",
  "x-control-plane-api-version", "access-control-allow-origin", "access-control-allow-credentials", "vary",
  "access-control-allow-methods", "access-control-allow-headers", "access-control-max-age",
]);
export const RESPONSE_LIMIT = 64 * 1024;
const CSP = "default-src 'none'; style-src 'unsafe-inline'";

export function validateResponse(res: IncomingMessage, req: PublicRequest, cfg: PublicHttpConfig): OutgoingHttpHeaders | undefined {
  const h = singleHeaders(res.rawHeaders, "set-cookie");
  if (!h || [...h.keys()].some((name) => !RESPONSE_HEADERS.has(name)) || res.httpVersion !== "1.1") return undefined;
  const status = res.statusCode ?? 0;
  const navigation = req.path === LOGIN || req.path === CALLBACK;
  const success = req.preflightMethod || req.path === LOGOUT ? 204 : navigation ? 303 : 200;
  if (status !== success && (status < 400 || status > 599)) return undefined;
  const length = h.get("content-length");
  const encoding = h.get("transfer-encoding");
  if ((length !== undefined && (!/^(0|[1-9][0-9]*)$/.test(length) || Number(length) > RESPONSE_LIMIT))
    || (encoding !== undefined && (encoding !== "chunked" || length !== undefined || status === 204))
    || (status === 204 && length !== undefined)
    || (h.has("connection") && h.get("connection") !== "close")) return undefined;

  const headers: OutgoingHttpHeaders = {
    "cache-control": "no-store", "referrer-policy": "no-referrer", "x-frame-options": "DENY", "x-content-type-options": "nosniff",
  };
  for (const name of Object.keys(headers)) {
    if (h.has(name) && h.get(name) !== headers[name]) return undefined;
  }
  const location = h.get("location");
  if (status === 303) {
    if (!location || !validLocation(location, req.path, cfg)) return undefined;
    headers.location = location;
  } else if (location !== undefined) return undefined;
  const cookies = res.headers["set-cookie"] ?? [];
  // Preflight never sets a cookie. Logout clears it only on the actual POST.
  if (req.preflightMethod ? cookies.length > 0 : !validSetCookies(cookies, req.path, status)) return undefined;
  if (cookies.length) headers["set-cookie"] = cookies;

  const type = h.get("content-type");
  if (status === 200 || status >= 400) {
    if (type !== "application/json; charset=utf-8" && !(navigation && status >= 400 && type === "text/html; charset=utf-8")) return undefined;
    headers["content-type"] = type;
    if (type.startsWith("text/html")) {
      if (h.get("content-security-policy") !== CSP) return undefined;
      headers["content-security-policy"] = CSP;
    } else if (h.has("content-security-policy")) return undefined;
  } else if (type !== undefined || h.has("content-security-policy")) return undefined;

  const apiVersion = h.get("x-control-plane-api-version");
  if (apiVersion !== undefined) {
    if (!/^\d{1,6}\.\d{1,6}(?:\.\d{1,6})?$/.test(apiVersion)) return undefined;
    headers["x-control-plane-api-version"] = apiVersion;
  }
  const retry = h.get("retry-after");
  if (retry !== undefined) {
    if ((status !== 429 && status !== 503) || !/^\d{1,6}$/.test(retry)) return undefined;
    headers["retry-after"] = retry;
  }

  const acao = h.get("access-control-allow-origin");
  const credentials = h.get("access-control-allow-credentials");
  const vary = h.get("vary");
  if (acao !== undefined || credentials !== undefined) {
    if (!req.origin || acao !== req.origin || credentials !== "true") return undefined;
    headers["access-control-allow-origin"] = acao;
    headers["access-control-allow-credentials"] = "true";
  }
  const preflightHeaders = ["access-control-allow-methods", "access-control-allow-headers", "access-control-max-age"];
  if (req.preflightMethod && status === 204) {
    if (acao === undefined || vary !== "Origin, Access-Control-Request-Method, Access-Control-Request-Headers"
      || h.get("access-control-allow-methods") !== (req.read ? "GET" : "GET, HEAD, POST, OPTIONS")
      || h.get("access-control-allow-headers") !== (req.read ? undefined : "content-type, x-csrf-token, last-event-id")
      || h.get("access-control-max-age") !== "600") return undefined;
    headers.vary = vary;
    headers["access-control-allow-methods"] = req.preflightMethod;
    if (req.preflightMethod === "POST") headers["access-control-allow-headers"] = "x-csrf-token";
    headers["access-control-max-age"] = "600";
  } else {
    if (preflightHeaders.some((name) => h.has(name)) || (vary !== undefined && vary !== "Origin")) return undefined;
    if (vary || acao) headers.vary = "Origin";
  }
  return headers;
}
