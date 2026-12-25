// Agentic OS service worker: makes the Web app installable and gives a page load with no network
// a clear "Can't reach Agentic OS" screen. It caches the static shell only.
//
// Rules (keep them; the plane's auth and live views depend on them):
// - Never answer, cache or rewrite anything under <scope>/api/: data reads, commands, SSE streams
//   and the OIDC login, callback and logout routes all go straight to the network untouched.
// - Never cache a page (index.html). A page load is always fetched from the plane, so the app that
//   opens is the deployed one; only when the fetch fails is the static offline page shown.
// - Cache only content-hashed build assets (<scope>/assets/), the icons and the offline page.
//   None of them carries plane data.
// - Cross-origin requests (a split-origin API, fonts on another host) and non-GET requests are
//   left alone.
// - No automatic reload. A new deploy is announced in the page ("New version · Reload") by
//   src/pwa/register.ts, which compares the page's build stamp with build.json.
/* global self, caches, fetch, Request, Response, URL */
"use strict";

const VERSION = "aos-shell-v2"; // bump when a precached file below changes
const SCOPE = new URL(self.registration.scope);
const BASE = SCOPE.pathname; // ends with "/"
const OFFLINE_URL = new URL("offline.html", SCOPE).href;
const PRECACHE = [
  "offline.html",
  "manifest.webmanifest",
  "icons/icon.svg",
  "icons/icon-192.png",
  "icons/icon-512.png",
  "icons/icon-maskable-512.png",
  "icons/apple-touch-icon-180.png",
].map((path) => new URL(path, SCOPE).href);
const MAX_ASSETS = 120;

/** How this worker treats a request: "bypass" (no respondWith), "page", "asset" or "static". */
function classify(request) {
  if (request.method !== "GET") return "bypass";
  const url = new URL(request.url);
  if (url.origin !== SCOPE.origin || !url.pathname.startsWith(BASE)) return "bypass";
  const path = url.pathname.slice(BASE.length - 1); // "/..." relative to the scope
  if (path === "/api" || path.startsWith("/api/")) return "bypass";
  if ((request.headers.get("accept") || "").includes("text/event-stream")) return "bypass";
  if (path === "/sw.js" || path === "/build.json") return "bypass";
  if (request.mode === "navigate") return "page";
  if (path.startsWith("/assets/")) return "asset";
  if (PRECACHE.includes(url.origin + url.pathname)) return "static";
  return "bypass";
}

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(VERSION);
    await cache.addAll(PRECACHE.map((url) => new Request(url, { cache: "reload" })));
    // This worker holds no page and no data, so taking over at once cannot show stale state.
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) if (name !== VERSION) await caches.delete(name);
    // Navigation preload stays off: with it, a bypassed navigation (the OIDC callback carries a
    // one-time code) could reach the plane twice, once as the preload and once as the fallback.
    if (self.registration.navigationPreload) await self.registration.navigationPreload.disable();
  })());
});

async function page(event) {
  try {
    return await fetch(event.request);
  } catch {
    const offline = await caches.match(OFFLINE_URL);
    return offline || new Response("Can't reach Agentic OS", { status: 503, headers: { "content-type": "text/plain; charset=utf-8" } });
  }
}

async function trim(cache) {
  const keys = (await cache.keys()).filter((r) => new URL(r.url).pathname.startsWith(`${BASE}assets/`));
  for (const old of keys.slice(0, Math.max(0, keys.length - MAX_ASSETS))) await cache.delete(old);
}

async function asset(event) {
  const cache = await caches.open(VERSION);
  const hit = await cache.match(event.request);
  if (hit) return hit;
  const response = await fetch(event.request);
  // Only a real file: the plane answers an unknown path with index.html, which must not be stored
  // under an asset name.
  const type = response.headers.get("content-type") || "";
  if (response.ok && response.type === "basic" && !type.startsWith("text/html")) {
    event.waitUntil(cache.put(event.request, response.clone()).then(() => trim(cache)));
  }
  return response;
}

async function staticFile(event) {
  const cache = await caches.open(VERSION);
  try {
    const response = await fetch(event.request);
    if (response.ok) event.waitUntil(cache.put(event.request, response.clone()));
    return response;
  } catch (error) {
    const hit = await cache.match(event.request);
    if (hit) return hit;
    throw error;
  }
}

self.addEventListener("fetch", (event) => {
  const kind = classify(event.request);
  if (kind === "page") event.respondWith(page(event));
  else if (kind === "asset") event.respondWith(asset(event));
  else if (kind === "static") event.respondWith(staticFile(event));
  // "bypass": no respondWith, so the browser sends the request exactly as it would without a worker.
});
