/**
 * Shared in-process API harness for browser walkthroughs (Demo A, visual
 * reference captures). Boots a real server against a temporary workspace with
 * an injected clock and an injected K3 probe transport — deterministic, no
 * provider credentials, no wall-clock waits.
 */
import { expect, request, type APIRequestContext, type BrowserContext, type ConsoleMessage, type Locator, type Page } from "@playwright/test";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentAdapter, AssistantId } from "@agent-plane/core";
import { Registry } from "../../api/src/modules/registry.js";
import { loadConfig, type ResolvedConfig } from "../../api/src/config.js";
import { openDb, type Db } from "../../api/src/db/index.js";
import { buildServer, type BuiltServer, type ServerDeps } from "../../api/src/server.js";
import type { CatalogSource } from "../../api/src/modules/model-catalog.js";
import type { QuotaProbeFn, ProbeOutcome } from "../../api/src/modules/quota-probe.js";
import type { SessionInputAdapterResolver } from "../../api/src/modules/session-input.js";
import { credentialPath, readCredential } from "../../api/src/auth/credential-file.js";
import { mintBootstrapToken } from "../../api/src/auth/bootstrap-token.js";

/**
 * With the Composer off the plane answers the composition routes with a 404 `composer_disabled`:
 * the documented signal, and the only one, because `/api/workspace` does not advertise it. The
 * browser logs that 404 as a console error. It is the page probing, not a defect, so specs that
 * assert a clean console skip exactly this message.
 */
export const composerProbe = (m: ConsoleMessage) =>
  /status of 404/.test(m.text()) && /\/api\/tasks\/[^/]+\/(compose|composition(\/budget)?)$/.test(m.location().url);

/** The Overview opens on Orbit. Specs that read the inspector or the register open both under it first. */
export async function showDiagnostics(page: Page) {
  const orbit = page.getByRole("group", { name: "Overview view" }).getByRole("button", { name: "Orbit", exact: true });
  if (await orbit.getAttribute("aria-pressed") !== "true") await orbit.click();
  await expect(page.getByRole("region", { name: "Task orbital map" })).toBeVisible();
  for (const name of [/^All missions/, "Details"]) {
    const toggle = page.locator(".orbit-tools").getByRole("button", { name });
    if (await toggle.getAttribute("aria-expanded") !== "true") await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
  }
}

/** The Missions home says one sentence: what needs you, what finished, or that all is clear. */
export const missionsHome = (page: Page) => page.getByRole("main").locator(".shell-home").getByRole("heading", { level: 1 });

/** The Agents page's title says who has the most room, so it is found by its place, not by its words. */
export const agentsTitle = (page: Page) => page.getByRole("main").locator(".agents-head").getByRole("heading", { level: 1 });

/** One agent's vessel on the Agents page. The panel under the vessels follows the chosen one. */
export const agentVessel = (page: Page, id: string) => page.getByRole("group", { name: "Agents", exact: true }).locator(`[data-agent="${id}"]`);

/** Picks where the next message works, in the + menu of the box. */
export async function pickRepository(scope: Locator, entry: string) {
  await scope.getByRole("button", { name: "Composer options" }).click();
  await scope.getByRole("menuitem", { name: /^Repository/ }).click();
  await scope.getByRole("menuitemradio", { name: new RegExp(`^${entry.split("/").at(-1)}( |$)`) }).click();
}

/** The history is closed on the home until it is opened. On a wide screen it then stays open. */
export async function openHistory(page: Page) {
  await expect(page.locator(".missions-lead")).toBeAttached();
  const history = page.getByRole("complementary", { name: "Mission history" });
  if (!await history.isVisible()) await page.getByRole("button", { name: /^All missions/ }).click();
  await expect(history).toBeVisible();
  return history;
}

/** Missions is the one place a mission is written. Specs that compose from the Overview go there in place. */
export async function openMissions(page: Page) {
  await page.evaluate(() => { window.location.hash = "#/shell"; });
  await expect(missionsHome(page)).toBeVisible();
}

/**
 * The app opens on Missions (home). Walkthroughs written against the Overview start there by
 * changing the hash in place: no reload, so in-memory state and the session cookie are untouched.
 */
export async function openOverview(page: Page) {
  await expect(missionsHome(page)).toBeVisible();
  await page.evaluate(() => { window.location.hash = "#/overview"; });
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
}

export const A = "fake-a" as AssistantId;
export const B = "fake-b" as AssistantId;

export class Clock {
  constructor(public current = new Date("2026-09-06T12:00:00.000Z")) {}
  now = () => this.current;
  advance(ms: number) {
    this.current = new Date(this.current.getTime() + ms);
  }
}

/** Deterministic K3 transport: an assistant with `demoProbe: "ok"` exposes an
 * idle endpoint; any other reports unsupported with its reason. */
export const demoProbe =
  (clock: Clock): QuotaProbeFn =>
  async (_provider, options): Promise<ProbeOutcome> => {
    if ((options as { demoProbe?: string }).demoProbe === "ok") {
      return {
        status: "ok",
        buckets: [
          {
            bucket: "five_hour",
            usedPercent: 37,
            resetsAt: new Date(clock.current.getTime() + 5 * 3_600_000).toISOString(),
          },
        ],
      };
    }
    return { status: "unsupported", buckets: [], detail: "no verified idle quota endpoint for fake (demo)" };
  };

export interface Harness {
  home: string;
  db: Db;
  built: BuiltServer;
  clock: Clock;
  origin: string;
  close(): Promise<void>;
  openApp(context: BrowserContext): Promise<Page>;
  privileged(): Promise<APIRequestContext>;
  waitForState(id: string, expected: string): Promise<void>;
}

export async function boot(
  port: number,
  prefix: string,
  assistants: ResolvedConfig["assistants"],
  clock = new Clock(),
  configure?: (config: ResolvedConfig) => void,
  adapters: ReadonlyMap<string, AgentAdapter> = new Map(),
  /** K8 catalog seam — scripted in-process benchmark/price evidence, never the network. */
  modelCatalogSources?: CatalogSource[],
  /**
   * Session-input delivery seam. Without it the server's own resolver applies,
   * which is what every walkthrough that is not about delivery faults wants.
   */
  sessionInputAdapters?: SessionInputAdapterResolver,
  /** Further server seams (e.g. the demo journey's fake `autopilotGitHub`), passed through as given. */
  serverDeps?: Partial<Omit<ServerDeps, "config" | "db" | "registry" | "now" | "quotaProbeFn">>,
): Promise<Harness> {
  const home = mkdtempSync(join(tmpdir(), `${prefix}-`));
  const config = loadConfig({ AGENT_PLANE_HOME: home });
  config.api.port = port; // server's own `origin` (bootstrap `aud`) is derived from config, not listen()
  config.assistants = assistants;
  config.scheduler = { ...config.scheduler!, enabled: true, quotaProbe: true };
  configure?.(config);
  const db = openDb(config.dbPath);
  // Use the server's supported dependency injection and the public adapter read.
  class TestRegistry extends Registry {
    override adapter(id: string): AgentAdapter {
      return adapters.get(id) ?? super.adapter(id);
    }
  }
  const registry = new TestRegistry(db, config);
  const built = buildServer({
    config, db, registry, now: clock.now, quotaProbeFn: demoProbe(clock),
    ...(modelCatalogSources ? { modelCatalogSources } : {}),
    ...(sessionInputAdapters ? { sessionInputAdapters } : {}),
    ...serverDeps,
  });
  built.registry.init();
  await built.registry.syncAll();
  await built.app.listen({ host: "127.0.0.1", port });
  const origin = `http://127.0.0.1:${port}`;
  const pages = new Set<Page>();
  const currentSecret = () =>
    readCredential(credentialPath(loadConfig({ AGENT_PLANE_HOME: home }).dir)).secrets.at(-1)!;

  /** Ephemeral single-use launcher page that bootstraps the SPA session (mirrors auth.spec). */
  const launcher = async (): Promise<{ url: string; server: Server }> => {
    let served = false;
    const secret = currentSecret();
    const server = createServer((_, res) => {
      if (served) {
        res.writeHead(410).end();
        return;
      }
      served = true;
      const token = mintBootstrapToken(secret, {
        aud: origin,
        lo: url,
        cap: secret.capabilities,
        exp: Math.floor(clock.current.getTime() / 1000) + 30,
      });
      res.setHeader("content-type", "text/html");
      res.end(
        `<form method=POST action="${origin}/api/auth/bootstrap"><input name=token value="${token}"></form><script>document.forms[0].submit()</script>`,
      );
      server.close();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port: p } = server.address() as { port: number };
    const url = `http://127.0.0.1:${p}`;
    return { url, server };
  };

  return {
    home,
    db,
    built,
    clock,
    origin,
    async close() {
      await Promise.all([...pages].map(page => page.close()));
      // Settle scripted sessions while their durable store is still open.
      // Independent sessions can drain concurrently; eight slow adapters should
      // not consume eight consecutive cancellation windows during teardown.
      await Promise.all(built.tasks.list().filter(task => built.orchestrator.isActive(task.id)).map(async task => {
        await built.orchestrator.cancelTask(task.id);
        await expect.poll(() => built.orchestrator.isActive(task.id), { timeout: 10000 }).toBe(false);
      }));
      // Browser route interception can leave speculative/aborted HTTP sockets
      // open after page.close(). Clients and providers are already stopped.
      built.app.server.closeAllConnections();
      await built.app.close();
      if (db.open) db.close();
      rmSync(home, { recursive: true, force: true });
    },
    async openApp(context) {
      const l = await launcher();
      const page = await context.newPage();
      pages.add(page);
      await page.clock.setFixedTime(clock.current);
      await page.goto(l.url);
      await expect(page.getByRole("navigation", { name: "System" })).toBeVisible();
      await openOverview(page);
      return page;
    },
    privileged: () =>
      request.newContext({
        baseURL: origin,
        extraHTTPHeaders: { Authorization: `Bearer ${currentSecret().secret}` },
      }),
    waitForState: (id, expected) =>
      expect.poll(() => built.tasks.get(id)?.state, { timeout: 30_000, intervals: [100] }).toBe(expected),
  };
}

/** The full record behind an answer: show the steps, then "All details". */
export async function openAllDetails(page: Page) {
  const steps = page.getByRole("button", { name: /(Show|Hide) steps/ });
  if ((await steps.getAttribute("aria-expanded")) !== "true") await steps.click();
  await page.getByRole("button", { name: "All details", exact: true }).click();
}

/** Everything behind the answer lives in one panel; open it on a tab. */
export async function openPanel(page: Page, tab: "Steps" | "Checks" | "Agent" | "Usage") {
  await openAllDetails(page);
  await page.getByRole("group", { name: "Details to show" }).getByRole("button", { name: tab }).click();
}

/** Open one tile of Mission details (none is open on arrival), and one of its folds. */
export async function openTile(page: Page, tile: "Time" | "Changes" | "Checks" | "Usage" | "Agent" | "Setup", fold?: string | RegExp) {
  const button = page.getByRole("group", { name: "Mission details" }).getByRole("button", { name: new RegExp(`^${tile}`) });
  if ((await button.getAttribute("aria-expanded")) !== "true") await button.click();
  const panel = page.getByRole("region", { name: tile, exact: true });
  await expect(panel).toBeVisible();
  if (fold) {
    const details = panel.locator("details.task-fold").filter({ has: page.locator("summary", { hasText: fold }) });
    if (!(await details.evaluate(el => (el as HTMLDetailsElement).open))) await details.locator(":scope > summary").click();
  }
  return panel;
}
