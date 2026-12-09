import { apiUrl } from "../api-origin.js";

/**
 * Remote mode (B2) as the browser sees it. On a private Web link or an authenticated gateway the API answers
 * `GET /api/auth/session` with the remote session and its CSRF token; on the local listener that
 * route does not exist, so the app keeps today's local behaviour. The CSRF token lives only in this
 * module's memory: never in storage, a cookie JavaScript can read, or a URL.
 */
export type AuthMode = "local" | "remote" | "signin";

interface RemoteSession { csrfToken: string | null; idleExpiresAt: string; expiresAt: string; idleTtlSeconds: number }

let session: RemoteSession | null = null;
let remote = false;
let gateway = false;
const RETURN_KEY = "acp.remote.returnHash";
const UNSAFE = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export const isRemoteMode = () => remote;
export const isGatewayMode = () => gateway;

/** Probes the plane once at startup. Network failure is "local": the local app shows its own errors. */
export async function loadAuthMode(): Promise<AuthMode> {
  let res: Response;
  try { res = await fetch(apiUrl("/api/auth/session"), { credentials: "include", cache: "no-store" }); } catch { return "local"; }
  if (res.ok) {
    const body = (await res.json().catch(() => ({}))) as Partial<RemoteSession> & { mode?: string };
    if (body.mode !== "remote" && body.mode !== "gateway") return "local";
    remote = true;
    gateway = body.mode === "gateway";
    session = { csrfToken: body.csrfToken ?? null, idleExpiresAt: body.idleExpiresAt ?? "", expiresAt: body.expiresAt ?? "", idleTtlSeconds: body.idleTtlSeconds ?? 0 };
    restoreReturnHash();
    return "remote";
  }
  if (res.status === 401) {
    const body = (await res.json().catch(() => ({}))) as { mode?: string };
    if (body.mode === "remote") { remote = true; session = null; return "signin"; }
  }
  return "local";
}

/** Headers an unsafe request needs on the remote listener. Empty in local mode. */
export function csrfHeaders(method: string | undefined): Record<string, string> {
  if (!remote || !session?.csrfToken || !UNSAFE.has((method ?? "GET").toUpperCase())) return {};
  return { "x-csrf-token": session.csrfToken };
}

/** Top-level navigation to the plane's login. The current screen is restored after the round trip. */
export function startSignIn(): void {
  try { if (location.hash && location.hash !== "#/") sessionStorage.setItem(RETURN_KEY, location.hash); } catch { /* storage may be blocked */ }
  location.assign(apiUrl("/api/auth/login"));
}

export function restoreReturnHash(): void {
  try {
    const hash = sessionStorage.getItem(RETURN_KEY);
    sessionStorage.removeItem(RETURN_KEY);
    // Only an in-app hash route is restored (never a URL).
    if (hash && /^#\/[A-Za-z0-9/_\-.%]*$/.test(hash)) location.hash = hash;
  } catch { /* storage may be blocked */ }
}

export async function signOut(): Promise<void> {
  try { await fetch(apiUrl("/api/auth/logout"), { method: "POST", credentials: "include", headers: csrfHeaders("POST") }); } finally { session = null; }
}

let lastActivity = 0;
/**
 * Real operator interaction keeps the session from idling out; polling and streams never do.
 * At most one ping a minute.
 */
export function noteActivity(now = Date.now()): void {
  if (!remote || !session || now - lastActivity < 60_000) return;
  lastActivity = now;
  void fetch(apiUrl("/api/auth/activity"), { method: "POST", credentials: "include", headers: csrfHeaders("POST") }).catch(() => undefined);
}

/** Test hook. */
export function resetRemoteAuthForTest(): void { session = null; remote = false; gateway = false; lastActivity = 0; }
