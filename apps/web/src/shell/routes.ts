import { useEffect, useState } from "react";

export const APPLICATIONS = [
  { screen: "apps", label: "Apps", icon: "M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z" },
  { screen: "overview", label: "Overview", icon: "m3 10 9-7 9 7v10h-6v-6H9v6H3Z" },
  { screen: "agents", label: "Agents", icon: "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M16 3a4 4 0 0 1 0 8M22 21v-2a4 4 0 0 0-3-3.87M13 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0" },
  { screen: "memory", label: "Memory", icon: "M20 6c0 2-4 3-8 3S4 8 4 6s4-3 8-3 8 1 8 3ZM4 6v12c0 2 4 3 8 3s8-1 8-3V6M4 12c0 2 4 3 8 3s8-1 8-3" },
  { screen: "routing", label: "Routing", icon: "M7 7v10M7 12h10V7M10 4a3 3 0 1 1-6 0 3 3 0 0 1 6 0M10 20a3 3 0 1 1-6 0 3 3 0 0 1 6 0M20 4a3 3 0 1 1-6 0 3 3 0 0 1 6 0" },
  { screen: "traces", label: "Traces", icon: "M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01" },
  { screen: "tools", label: "Tools", icon: "m14 6 4 4 4-4a7 7 0 0 1-9 9l-6 6a3 3 0 0 1-4-4l6-6a7 7 0 0 1 9-9Z" },
  { screen: "settings", label: "Settings", icon: "M4 6h16M4 12h16M4 18h16M8 3v6M16 9v6M10 15v6" },
  { screen: "discover", label: "Discover", icon: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18M15.5 8.5l-2 5-5 2 2-5Z" },
  { screen: "instructions", label: "Instructions", icon: "M6 3h9l4 4v14H6ZM15 3v4h4M9 12h7M9 16h7" },
  { screen: "usage", label: "Usage", icon: "M3 21h18M6 17v-5M11 17V8M16 17v-3M21 17V4" },
  { screen: "health", label: "Health", icon: "M3 12h4l3 8 4-16 3 8h4" },
  { screen: "about", label: "About", icon: "M12 8h.01M11 12h1v5m9-5a9 9 0 1 1-18 0 9 9 0 0 1 18 0" },
] as const;
export type Application = typeof APPLICATIONS[number]["screen"];

/** The standalone shell (`#/shell`, alias `#/mission`) as a first-class destination. */
export const MISSIONS = { screen: "shell", label: "Missions", icon: "M21 12a8 8 0 0 1-11.6 7.1L4 20.5l1.4-5.1A8 8 0 1 1 21 12ZM8.5 10.5h7M8.5 14h4.5" } as const;
const app = (screen: Application) => APPLICATIONS.find(a => a.screen === screen)!;
/**
 * The rail starts with Missions, Apps and Overview, Agents and Settings second. Tools, Discover and Instructions are tabs of Apps. Memory, Routing, Traces,
 * Usage, Health and About stay off the rail too: their URLs keep working, Settings links them and Spotlight lists them.
 */
export const NAVIGATION = {
  primary: [MISSIONS, app("apps"), app("overview")],
  system: [app("agents"), app("settings")],
  hidden: [app("memory"), app("routing"), app("traces"), app("tools"), app("discover"), app("instructions"), app("usage"), app("health"), app("about")],
} as const;
const APPS_TABS: readonly string[] = ["tools", "discover", "instructions"];
/** The rail item to mark while a page that is off the rail is open. */
const RAIL_ITEM = new Map<NavScreen, NavScreen>(NAVIGATION.hidden.map(n => [n.screen, APPS_TABS.includes(n.screen) ? "apps" : "settings"]));
export const MISSION_IDEAS_PATH = "missions/board/ideas";
/** Recurring missions the plane starts on its own. Under `missions/board/`, so no mission ID is reserved. */
export const MISSION_SCHEDULED_PATH = "missions/board/scheduled";

export type NavScreen = Application | "shell";
export type Route = { screen: "shell"; taskId?: string; key: string } | { screen: Application | "unavailable"; key: string } | { screen: "ideas"; ideaId?: string; key: string } | { screen: "scheduled"; scheduleId?: string; key: string } | { screen: "mission"; taskId: string; focus?: "approval"; key: string };

/**
 * Missions is home: a bare URL, `#/` and `#/missions` all open it. `#/missions/<id>` stays the
 * mission's detail page, because the MCP and the notifier send that link. `#/missions/<id>/approval`
 * is the same page, opened on the approval waiting for the owner (the notifier's awaiting-approval
 * link). It carries no approval ID: the page shows whichever approval is pending now, and answering
 * stays in the signed-in session.
 */
export function readRoute(hash = window.location.hash): Route {
  if (!hash.startsWith("#/")) return { screen: "shell", key: "shell" };
  const path = hash.slice(2).replace(/\/$/, "");
  if (APPLICATIONS.some(a => a.screen === path)) return { screen: path as Application, key: path };
  if (path === "shell" || path === "" || path === "missions") return { screen: "shell", key: "shell" };
  if (path === MISSION_IDEAS_PATH) return { screen: "ideas", key: path };
  if (path === MISSION_SCHEDULED_PATH) return { screen: "scheduled", key: path };
  if (path.startsWith(`${MISSION_SCHEDULED_PATH}/`)) {
    try {
      const scheduleId = decodeURIComponent(path.slice(MISSION_SCHEDULED_PATH.length + 1));
      if (/^[\w-]+$/.test(scheduleId)) return { screen: "scheduled", scheduleId, key: path };
    } catch { /* malformed route */ }
  }
  if (path.startsWith(`${MISSION_IDEAS_PATH}/`)) {
    const ideaId = path.slice(MISSION_IDEAS_PATH.length + 1);
    if (/^[a-f0-9-]{36}$/.test(ideaId)) return { screen: "ideas", ideaId, key: path };
  }
  const match = /^(missions|shell)\/([^/]+)(\/approval)?$/.exec(path);
  if (match && !(match[3] && match[1] === "shell")) {
    try {
      const taskId = decodeURIComponent(match[2]!);
      // Task IDs are opaque identifiers, never URL paths.
      if (/^[\w-]+$/.test(taskId)) {
        return match[1] === "shell" ? { screen: "shell", taskId, key: path }
          : { screen: "mission", taskId, ...(match[3] ? { focus: "approval" as const } : {}), key: path };
      }
    } catch { /* malformed route */ }
  }
  return { screen: "unavailable", key: path };
}

/** Every route that belongs to Missions: a conversation, a mission's detail, Ideas and Scheduled. */
const isMissionsRoute = (route: Route) =>
  route.screen === "shell" || route.screen === "mission" || route.screen === "ideas" || route.screen === "scheduled";

/** The rail destination a route belongs to; a mission's detail and its shell conversation are Missions. */
export function navigationScreen(route: Route): NavScreen | undefined {
  if (isMissionsRoute(route)) return "shell";
  if (route.screen === "unavailable") return undefined;
  return RAIL_ITEM.get(route.screen) ?? route.screen;
}

/** The page's own name, for the top bar and the document title. */
export function screenLabel(route: Route): string {
  const screen = isMissionsRoute(route) ? "shell" : route.screen;
  return [...NAVIGATION.primary, ...NAVIGATION.system, ...NAVIGATION.hidden].find(n => n.screen === screen)?.label ?? "Page unavailable";
}

export function useShellRoute() {
  const [route, setRoute] = useState(readRoute);
  useEffect(() => {
    const change = () => {
      if (!window.location.hash || window.location.hash.startsWith("#/")) setRoute(readRoute());
    };
    window.addEventListener("hashchange", change);
    return () => window.removeEventListener("hashchange", change);
  }, []);
  return [route] as const;
}
