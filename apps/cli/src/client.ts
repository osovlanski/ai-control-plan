/**
 * The `aos` CLI's only way to reach the plane: its HTTP routes, with the same bearer credential
 * file Cockpit reads. The CLI never opens the database, writes config or calls an adapter
 * (design §E: "Neither client reads the DB, writes config or calls an adapter").
 */
import { capabilityGranted, redactSecrets } from "@agent-plane/core";
import { readApiEndpoint } from "../../api/src/config.js";
import { credentialPath, isActive, readCredential, type CredentialSecret } from "../../api/src/auth/credential-file.js";

export type Method = "GET" | "POST" | "PUT";

interface RequestOptions { signal?: AbortSignal; body?: unknown; redirect?: RequestRedirect }

export interface PlaneClient {
  /** One request with an optional JSON body. Resolves to the parsed JSON of a 2xx answer; throws `PlaneError` otherwise. */
  request<T>(method: Method, path: string, options?: RequestOptions): Promise<T>;
  /** Read a Markdown projection from the plane. */
  markdown(path: string): Promise<string>;
  /**
   * A GET of a server-sent-event route. `onFrame` gets each `data:` frame's parsed JSON; returning
   * `true` closes the stream, as does aborting `signal`. Resolves when either stops it or the
   * plane ends the stream or the connection drops. An HTTP failure that is safe to retry
   * also ends this attempt.
   */
  stream(path: string, onFrame: (frame: unknown) => boolean | void | Promise<boolean | void>, signal?: AbortSignal): Promise<"stopped" | "ended">;
}

export class PlaneError extends Error {
  constructor(message: string, readonly status?: number, readonly reason?: string) { super(message); this.name = "PlaneError"; }
}

class PlaneConnectionError extends PlaneError {}

export function retryableRead(error: unknown): boolean {
  return error instanceof PlaneConnectionError
    || (error instanceof PlaneError && retryableStatus(error.status));
}

function retryableStatus(status?: number): boolean {
  return status !== undefined && [408, 429, 500, 502, 503, 504].includes(status);
}

/** The plane refuses a non-loopback bind (remote mode is not built), so a bearer never leaves this host. */
export function assertLoopbackOrigin(origin: string): URL {
  let url: URL;
  try { url = new URL(origin); } catch { throw new PlaneError(`Not a URL: ${JSON.stringify(origin)}`); }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (url.protocol !== "http:" || !["127.0.0.1", "::1", "localhost"].includes(host)) {
    throw new PlaneError(`Refusing ${url.origin}: aos only talks to a plane on loopback (http://127.0.0.1:<port>)`);
  }
  if (url.pathname !== "/" || url.search || url.hash || url.username || url.password) {
    throw new PlaneError(`Refusing ${JSON.stringify(origin)}: give the origin only, e.g. http://127.0.0.1:4176`);
  }
  return url;
}

/** The newest active secret that holds `capability`, as `open-web` selects one. */
export function selectSecret(secrets: readonly CredentialSecret[], capability: string, now = new Date()): CredentialSecret | undefined {
  return secrets.filter((s) => isActive(s, now) && capabilityGranted(s.capabilities, capability)).at(-1);
}

export function httpClient(origin: string, secret: string, fetchImpl: typeof fetch = fetch): PlaneClient {
  const base = assertLoopbackOrigin(origin).origin;
  const fail = (method: string, path: string, e: unknown) =>
    new PlaneConnectionError(`${method} ${path}: no answer from ${base} (${redactSecrets(e instanceof Error ? e.message : String(e))}). Is the plane running?`);
  const httpError = (method: string, path: string, res: Response, text: string) => {
    let body: { error?: unknown; reason?: unknown } | undefined;
    try { body = JSON.parse(text); } catch { /* keep the HTTP status */ }
    const detail = typeof body?.error === "string" ? `: ${redactSecrets(body.error)}` : "";
    const reason = typeof body?.reason === "string" ? body.reason : undefined;
    return new PlaneError(`${method} ${path}: HTTP ${res.status}${detail}`, res.status, reason);
  };
  async function read(method: Method, path: string, accept: string, options: RequestOptions = {}) {
    let res: Response;
    try {
      res = await fetchImpl(`${base}${path}`, {
        method, signal: options.signal, redirect: options.redirect,
        headers: { authorization: `Bearer ${secret}`, accept, ...(options.body === undefined ? {} : { "content-type": "application/json" }) },
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
      });
    } catch (e) {
      throw fail(method, path, e);
    }
    const text = await res.text().catch((e: unknown) => { throw fail(method, path, e); });
    if (!res.ok) throw httpError(method, path, res, text);
    return { res, text };
  }
  return {
    async stream(path, onFrame, signal) {
      const controller = new AbortController();
      const streamSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
      if (streamSignal.aborted) return "stopped";
      try {
        let res: Response;
        try {
          res = await fetchImpl(`${base}${path}`, {
            method: "GET", signal: streamSignal,
            headers: { authorization: `Bearer ${secret}`, accept: "text/event-stream" },
          });
        } catch {
          return streamSignal.aborted ? "stopped" : "ended";
        }
        if (streamSignal.aborted) return "stopped";
        if (retryableStatus(res.status)) return "ended";
        if (!res.ok) throw httpError("GET", path, res, await res.text().catch(() => ""));
        if (!res.body) throw new PlaneError(`GET ${path}: HTTP ${res.status} with no stream body`, res.status);
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        try {
          while (!streamSignal.aborted) {
            const chunk = await reader.read().catch(() => undefined);
            if (streamSignal.aborted) return "stopped";
            if (!chunk || chunk.done) return "ended";
            buffer += decoder.decode(chunk.value, { stream: true });
            let boundary: RegExpExecArray | null;
            while (!streamSignal.aborted && (boundary = /\r?\n\r?\n/.exec(buffer))) {
              const block = buffer.slice(0, boundary.index);
              buffer = buffer.slice(boundary.index + boundary[0].length);
              const data = block.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n");
              if (!data) continue; // a comment (":ok") or keep-alive
              let frame: unknown;
              try { frame = JSON.parse(data); } catch { throw new PlaneError(`GET ${path}: a stream frame that is not JSON`); }
              if (await onFrame(frame) === true) return "stopped";
            }
          }
          return "stopped";
        } finally {
          controller.abort();
          await reader.cancel().catch(() => undefined);
        }
      } finally {
        controller.abort();
      }
    },
    async markdown(path) {
      const { res, text } = await read("GET", path, "text/markdown");
      if (res.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "text/markdown") {
        throw new PlaneError(`GET ${path}: HTTP ${res.status} with a body that is not Markdown`, res.status);
      }
      return text;
    },
    async request<T>(method: Method, path: string, options: RequestOptions = {}): Promise<T> {
      const { res, text } = await read(method, path, "application/json", options);
      let body: unknown;
      try { body = text ? JSON.parse(text) : undefined; } catch { body = undefined; }
      if (body === undefined) throw new PlaneError(`${method} ${path}: HTTP ${res.status} with a body that is not JSON`, res.status);
      return body as T;
    },
  };
}

export interface ConnectOptions { api?: string; credential?: string; env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch; now?: () => Date }

/**
 * Resolves the plane's origin and credential without writing anything: `--api` / `AOS_API_URL`,
 * else the workspace config's `api.host:port`; `--credential` / `AOS_CREDENTIAL_FILE`, else the
 * workspace's `api-credential.json`. The origin is checked for loopback before the file is read.
 */
export function connect(capability: string, options: ConnectOptions = {}): PlaneClient {
  const env = options.env ?? process.env;
  const explicit = options.api ?? env.AOS_API_URL;
  const endpoint = explicit === undefined || (options.credential ?? env.AOS_CREDENTIAL_FILE) === undefined ? readApiEndpoint(env) : undefined;
  const origin = explicit ?? `http://${endpoint!.host.includes(":") ? `[${endpoint!.host}]` : endpoint!.host}:${endpoint!.port}`;
  assertLoopbackOrigin(origin);
  const path = options.credential ?? env.AOS_CREDENTIAL_FILE ?? credentialPath(endpoint!.dir);
  let secrets: CredentialSecret[];
  try { secrets = readCredential(path).secrets; } catch (e) {
    // F2: a missing file is the common first-run case; say what it is and how to get one.
    if ((e as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      throw new PlaneError(`No workspace credential found at ${path}. Start the plane once (pnpm dev) to create it, or pass --credential <path> or set AOS_CREDENTIAL_FILE.`);
    }
    throw new PlaneError(e instanceof Error ? e.message : String(e));
  }
  const secret = selectSecret(secrets, capability, options.now?.());
  if (!secret) throw new PlaneError(`No active credential in ${path} holds ${capability}; run: pnpm --filter @agent-plane/api rotate`);
  return httpClient(origin, secret.secret, options.fetchImpl);
}
