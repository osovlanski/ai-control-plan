/**
 * public/sw.js decides per request whether it answers at all. These cases pin the rules the
 * plane's auth and live views depend on: nothing under /api (reads, commands, SSE, OIDC login and
 * callback) is ever answered by the worker, and pages are never served from a cache.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

type Kind = "bypass" | "page" | "asset" | "static";
type FakeRequest = { method: string; url: string; mode: string; headers: Headers };

function loadWorker(scope: string): (req: FakeRequest) => Kind {
  const source = readFileSync(fileURLToPath(new URL("../../public/sw.js", import.meta.url)), "utf8");
  const context: Record<string, unknown> = { URL, Headers, Request, Response, caches: {}, fetch: () => undefined };
  context.self = { registration: { scope }, addEventListener: () => undefined };
  runInNewContext(source, context);
  return context.classify as (req: FakeRequest) => Kind;
}

const req = (url: string, init: Partial<Omit<FakeRequest, "headers">> & { accept?: string } = {}): FakeRequest => ({
  method: init.method ?? "GET", url, mode: init.mode ?? "cors", headers: new Headers(init.accept ? { accept: init.accept } : {}),
});

describe("service worker request rules", () => {
  const origin = "https://aos.example.ts.net";
  const classify = loadWorker(`${origin}/`);

  it("never answers API reads, commands, streams or the OIDC routes", () => {
    for (const path of ["/api/tasks", "/api/stream", "/api/auth/session", "/api/auth/login", "/api", "/api/tasks/T1/events"]) {
      expect(classify(req(`${origin}${path}`)), path).toBe("bypass");
      expect(classify(req(`${origin}${path}`, { mode: "navigate" })), `navigate ${path}`).toBe("bypass");
    }
    expect(classify(req(`${origin}/api/auth/callback?state=s&code=c`, { mode: "navigate" }))).toBe("bypass");
    expect(classify(req(`${origin}/api/auth/logout`, { method: "POST" }))).toBe("bypass");
    expect(classify(req(`${origin}/anything`, { accept: "text/event-stream" }))).toBe("bypass");
  });

  it("leaves non-GET, cross-origin, the worker script and the build stamp alone", () => {
    expect(classify(req(`${origin}/`, { method: "POST", mode: "navigate" }))).toBe("bypass");
    expect(classify(req("https://api.example.com/assets/x.js"))).toBe("bypass");
    expect(classify(req("https://api.example.com/", { mode: "navigate" }))).toBe("bypass");
    expect(classify(req(`${origin}/sw.js`))).toBe("bypass");
    expect(classify(req(`${origin}/build.json`))).toBe("bypass");
    expect(classify(req(`${origin}/random.txt`))).toBe("bypass");
  });

  it("handles page loads (network first, offline page on failure), hashed assets and its own static files", () => {
    expect(classify(req(`${origin}/`, { mode: "navigate" }))).toBe("page");
    expect(classify(req(`${origin}/assets/index-abc123.js`))).toBe("asset");
    expect(classify(req(`${origin}/assets/ibm-plex-sans-latin.woff2`))).toBe("asset");
    expect(classify(req(`${origin}/manifest.webmanifest`))).toBe("static");
    expect(classify(req(`${origin}/icons/icon-192.png`))).toBe("static");
  });

  it("keeps the rules relative to a non-root app base", () => {
    const nested = loadWorker(`${origin}/web/`);
    expect(nested(req(`${origin}/web/api/tasks`))).toBe("bypass");
    expect(nested(req(`${origin}/web/assets/a.js`))).toBe("asset");
    expect(nested(req(`${origin}/web/`, { mode: "navigate" }))).toBe("page");
    expect(nested(req(`${origin}/other/`, { mode: "navigate" }))).toBe("bypass");
  });
});
