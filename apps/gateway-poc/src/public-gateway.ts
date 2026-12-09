import { createHmac, randomBytes } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { createServer, request, type ServerResponse } from "node:http";
import { dirname, isAbsolute, normalize } from "node:path";
import type { Duplex } from "node:stream";
import { listenProtectedUnix } from "@agent-plane/core/protected-unix-listener";
import { PublicMissionAdmission, validPublicMissionBody, validPublicMissionError } from "@agent-plane/core/public-mission-reads";
import { RESPONSE_LIMIT, validateRequest, validateResponse } from "./public-contract.js";

export interface PublicGatewayOptions {
  socketPath: string;
  ingressGroupId: number;
  planeSocketPath: string;
  planeUserId: number;
  planeGroupId: number;
  apiOrigin: string;
  webOrigin: string;
  oidcAuthorizationEndpoint: string;
  oidcClientId: string;
}

const REQUEST_TIMEOUT = 10_000;
const SHUTDOWN_TIMEOUT = 5_000;

function socketPath(value: string): void {
  if (!isAbsolute(value) || normalize(value) !== value || value.endsWith("/") || value.includes("\0") || Buffer.byteLength(value) > 107) {
    throw new Error("Gateway requires a normalized absolute filesystem socket path");
  }
}

function httpsOrigin(value: string): URL {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.origin !== value) throw new Error("Gateway requires a canonical HTTPS origin");
  return url;
}

function protectedDirectory(path: string, uid: number, gid: number) {
  const dir = dirname(path);
  const entry = lstatSync(dir);
  if (realpathSync(dir) !== dir || !entry.isDirectory() || (entry.mode & 0o7777) !== 0o750) throw new Error("Unsafe Gateway socket directory");
  if (entry.uid !== uid || entry.gid !== gid) throw new Error("Incorrect socket directory ownership");
  for (let parent = dirname(dir); ; parent = dirname(parent)) {
    const ancestor = lstatSync(parent);
    if ((ancestor.uid !== 0 && ancestor.uid !== entry.uid) || ((ancestor.mode & 0o022) !== 0 && (ancestor.mode & 0o1000) === 0)) {
      throw new Error("Untrusted socket directory ancestor");
    }
    if (dirname(parent) === parent) break;
  }
}

function checkSocket(path: string, uid: number, gid: number) {
  const entry = lstatSync(path);
  if (!entry.isSocket() || entry.uid !== uid || entry.gid !== gid || (entry.mode & 0o7777) !== 0o660) throw new Error("Unsafe Gateway socket");
}

function addressKey(address: string): string {
  if (!address.includes(":")) return address;
  const host = new URL(`http://[${address}]/`).hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (!mapped) return host;
  const high = parseInt(mapped[1]!, 16);
  const low = parseInt(mapped[2]!, 16);
  return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
}

function reject(res: ServerResponse, status: number, retry?: number, origin?: string) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8", "connection": "close",
    "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff",
    ...(retry === undefined ? {} : { "retry-after": String(retry) }),
    ...(origin ? { "access-control-allow-origin": origin, "access-control-allow-credentials": "true", vary: "Origin" } : {}),
  });
  res.end(status === 502 ? '{"error":"Plane unavailable"}' : '{"error":"request rejected"}');
}

export async function startPublicGateway(opts: PublicGatewayOptions, signal?: AbortSignal): Promise<{ close: () => Promise<void> }> {
  if (process.platform !== "linux") throw new Error("Public Gateway requires Linux");
  socketPath(opts.socketPath);
  socketPath(opts.planeSocketPath);
  if (dirname(opts.socketPath) === dirname(opts.planeSocketPath)) throw new Error("Gateway and Plane sockets require separate directories");
  for (const id of [opts.ingressGroupId, opts.planeUserId, opts.planeGroupId]) {
    if (!Number.isInteger(id) || id < 0 || id >= 2 ** 32 - 1) throw new Error("Invalid Gateway socket owner or group ID");
  }
  const gatewayUserId = process.getuid!();
  protectedDirectory(opts.socketPath, gatewayUserId, opts.ingressGroupId);
  const api = httpsOrigin(opts.apiOrigin);
  const web = httpsOrigin(opts.webOrigin);
  const authorize = new URL(opts.oidcAuthorizationEndpoint);
  // The HTTP exception is restricted to loopback fake OIDC during development.
  const fakeIssuer = (process.env.NODE_ENV === "test" || process.env.NODE_ENV === "development") && authorize.protocol === "http:" && authorize.hostname === "127.0.0.1";
  if ((!fakeIssuer && authorize.protocol !== "https:") || authorize.href !== authorize.origin + authorize.pathname
    || authorize.href !== opts.oidcAuthorizationEndpoint || authorize.origin === api.origin || authorize.origin === web.origin
    || !/^[\x21-\x7e]{1,256}$/.test(opts.oidcClientId)) throw new Error("Invalid Gateway OIDC redirect configuration");

  const cfg = { api, web, authorize, clientId: opts.oidcClientId };
  const handled = new WeakSet<Duplex>();
  const readAdmission = new PublicMissionAdmission();
  const cookieKey = randomBytes(32);
  let closing: Promise<void> | undefined;
  let ready = false;
  const server = createServer({ maxHeaderSize: 16 * 1024, headersTimeout: REQUEST_TIMEOUT, requestTimeout: REQUEST_TIMEOUT, connectionsCheckingInterval: 1000 }, (req, res) => {
    if (handled.has(req.socket)) return;
    handled.add(req.socket);
    res.shouldKeepAlive = false;
    req.on("error", () => res.destroy());
    if (!ready || closing) return reject(res, 503);
    const checked = validateRequest(req, cfg);
    if (typeof checked === "number") return reject(res, checked);
    if (checked.read) {
      const candidate = checked.sessionCandidate;
      const digest = candidate && createHmac("sha256", cookieKey).update(candidate).digest("hex");
      const retry = readAdmission.admit(Date.now(), addressKey(checked.address), digest);
      if (retry !== undefined) return reject(res, 429, retry, checked.origin);
    }

    try {
      protectedDirectory(opts.planeSocketPath, opts.planeUserId, opts.planeGroupId);
      checkSocket(opts.planeSocketPath, opts.planeUserId, opts.planeGroupId);
    } catch {
      return reject(res, 502);
    }

    const upstream = request({
      socketPath: opts.planeSocketPath, method: checked.method, path: checked.target,
      headers: checked.headers, agent: false, maxHeaderSize: 16 * 1024,
    });
    upstream.maxHeadersCount = 0;
    const deadline = setTimeout(() => fail(), REQUEST_TIMEOUT);
    const fail = () => {
      clearTimeout(deadline);
      upstream.destroy();
      if (!res.headersSent && !res.destroyed) reject(res, 502);
    };
    res.once("close", () => {
      clearTimeout(deadline);
      upstream.destroy();
    });
    upstream.on("error", fail);
    upstream.on("information", fail);
    upstream.on("upgrade", (_response, socket) => { socket.destroy(); fail(); });
    upstream.once("response", (response) => {
      response.on("error", fail);
      const headers = validateResponse(response, checked, cfg);
      if (!headers) return fail();
      const chunks: Buffer[] = [];
      let bytes = 0;
      response.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > RESPONSE_LIMIT || ((response.statusCode === 303 || response.statusCode === 204) && bytes)) return fail();
        chunks.push(chunk);
      });
      response.on("end", () => {
        clearTimeout(deadline);
        if (!response.complete || response.rawTrailers.length) return fail();
        if (res.destroyed || res.headersSent) return;
        const body = Buffer.concat(chunks);
        if (checked.read && response.statusCode !== 204) {
          const raw = body.toString("utf8");
          try {
            const data: unknown = JSON.parse(raw);
            const valid = response.statusCode === 200 ? validPublicMissionBody(checked.read, data)
              : validPublicMissionError(response.statusCode!, data);
            // Only canonical JSON is part of the Plane contract. This also rejects duplicate keys.
            if (!valid || !body.equals(Buffer.from(JSON.stringify(data)))) return fail();
          } catch { return fail(); }
        }
        if (response.statusCode !== 204) headers["content-length"] = bytes;
        res.writeHead(response.statusCode!, { ...headers, connection: "close" });
        res.end(body);
      });
    });
    upstream.end();
  });

  // A finite byte limit applies to the full raw header block. Avoid Node truncating its field list.
  server.maxHeadersCount = 0;
  server.maxConnections = 64;
  server.on("checkContinue", (_req, res) => reject(res, 400));
  server.on("checkExpectation", (_req, res) => reject(res, 400));
  const badConnection = (socket: Duplex) => {
    if (handled.has(socket) || !socket.writable || socket.writableEnded) {
      socket.destroy();
      return;
    }
    socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n", () => socket.destroy());
  };
  server.on("clientError", (_error, socket) => badConnection(socket));
  server.on("connect", (_req, socket) => badConnection(socket));
  server.on("upgrade", (_req, socket) => badConnection(socket));

  const cleanupSocket = await listenProtectedUnix(server, opts.socketPath, gatewayUserId, opts.ingressGroupId, signal);
  ready = true;

  return {
    close: () => closing ??= new Promise<void>((resolve) => {
      const timer = setTimeout(() => server.closeAllConnections(), SHUTDOWN_TIMEOUT);
      server.close(() => { clearTimeout(timer); resolve(); });
    }).finally(cleanupSocket),
  };
}
