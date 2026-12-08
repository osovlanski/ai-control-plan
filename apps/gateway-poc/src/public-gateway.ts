import { lstatSync, realpathSync, chmodSync, chownSync } from "node:fs";
import { createServer, request, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname, isAbsolute, normalize } from "node:path";
import { RESPONSE_LIMIT, validateRequest, validateResponse } from "./public-contract.js";

export interface PublicGatewayOptions {
  socketPath: string;
  ingressGroupId: number;
  planeSocketPath: string;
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

function protectedDirectory(path: string, group?: number) {
  const dir = dirname(path);
  const entry = lstatSync(dir);
  if (realpathSync(dir) !== dir || !entry.isDirectory() || (entry.mode & 0o7777) !== 0o750) throw new Error("Unsafe Gateway socket directory");
  if (group !== undefined && (entry.uid !== process.getuid!() || entry.gid !== group)) throw new Error("Incorrect ingress directory ownership");
  for (let parent = dirname(dir); ; parent = dirname(parent)) {
    const ancestor = lstatSync(parent);
    if ((ancestor.uid !== 0 && ancestor.uid !== entry.uid) || ((ancestor.mode & 0o022) !== 0 && (ancestor.mode & 0o1000) === 0)) {
      throw new Error("Untrusted socket directory ancestor");
    }
    if (dirname(parent) === parent) break;
  }
  return entry;
}

function checkSocket(path: string, uid: number, gid: number) {
  const entry = lstatSync(path);
  if (!entry.isSocket() || entry.uid !== uid || entry.gid !== gid || (entry.mode & 0o7777) !== 0o660) throw new Error("Unsafe Gateway socket");
}

function reject(res: ServerResponse, status: number) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8", "connection": "close",
    "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff",
  });
  res.end(status === 502 ? '{"error":"Plane unavailable"}' : '{"error":"request rejected"}');
}

export async function startPublicGateway(opts: PublicGatewayOptions): Promise<{ close: () => Promise<void> }> {
  if (process.platform !== "linux") throw new Error("Public Gateway requires Linux");
  socketPath(opts.socketPath);
  socketPath(opts.planeSocketPath);
  if (dirname(opts.socketPath) === dirname(opts.planeSocketPath)) throw new Error("Gateway and Plane sockets require separate directories");
  if (!Number.isInteger(opts.ingressGroupId) || opts.ingressGroupId < 0 || opts.ingressGroupId >= 2 ** 32 - 1) throw new Error("Invalid ingress group ID");
  const ingress = protectedDirectory(opts.socketPath, opts.ingressGroupId);
  const api = httpsOrigin(opts.apiOrigin);
  const web = httpsOrigin(opts.webOrigin);
  const authorize = new URL(opts.oidcAuthorizationEndpoint);
  // The HTTP exception is restricted to loopback fake OIDC during development.
  const fakeIssuer = (process.env.NODE_ENV === "test" || process.env.NODE_ENV === "development") && authorize.protocol === "http:" && authorize.hostname === "127.0.0.1";
  if ((!fakeIssuer && authorize.protocol !== "https:") || authorize.href !== authorize.origin + authorize.pathname
    || authorize.href !== opts.oidcAuthorizationEndpoint || authorize.origin === api.origin || authorize.origin === web.origin
    || !/^[\x21-\x7e]{1,256}$/.test(opts.oidcClientId)) throw new Error("Invalid Gateway OIDC redirect configuration");

  const cfg = { api, web, authorize, clientId: opts.oidcClientId };
  const handled = new WeakSet<IncomingMessage["socket"]>();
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

    try {
      const directory = protectedDirectory(opts.planeSocketPath);
      checkSocket(opts.planeSocketPath, directory.uid, directory.gid);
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
        if (response.statusCode !== 204) headers["content-length"] = bytes;
        res.writeHead(response.statusCode!, { ...headers, connection: "close" });
        res.end(Buffer.concat(chunks));
      });
    });
    upstream.end();
  });

  // A finite byte limit applies to the full raw header block. Avoid Node truncating its field list.
  server.maxHeadersCount = 0;
  server.maxConnections = 64;
  server.on("checkContinue", (_req, res) => reject(res, 400));
  server.on("checkExpectation", (_req, res) => reject(res, 400));
  const badConnection = (socket: IncomingMessage["socket"]) => {
    if (handled.has(socket) || !socket.writable || socket.writableEnded) {
      socket.destroy();
      return;
    }
    socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n").destroySoon();
  };
  server.on("clientError", (_error, socket) => badConnection(socket));
  server.on("connect", (_req, socket) => badConnection(socket));
  server.on("upgrade", (_req, socket) => badConnection(socket));

  await new Promise<void>((resolve, rejectBind) => {
    server.once("error", rejectBind);
    // Linux creates the pathname during listen(). Begin owner-only before granting the ingress group.
    const mask = process.umask(0o177);
    try { server.listen({ path: opts.socketPath, exclusive: true }, resolve); } finally { process.umask(mask); }
  });
  try {
    chownSync(opts.socketPath, ingress.uid, ingress.gid);
    chmodSync(opts.socketPath, 0o660);
    checkSocket(opts.socketPath, ingress.uid, ingress.gid);
    ready = true;
  } catch (cause) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw cause;
  }

  return {
    close: () => closing ??= new Promise<void>((resolve) => {
      const timer = setTimeout(() => server.closeAllConnections(), SHUTDOWN_TIMEOUT);
      server.close(() => { clearTimeout(timer); resolve(); });
    }),
  };
}
