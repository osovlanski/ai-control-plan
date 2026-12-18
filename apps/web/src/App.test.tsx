import { afterEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "./App.js";

afterEach(() => vi.unstubAllGlobals());
const render = (hash: string) => {
  vi.stubGlobal("window", { location: { hash } });
  return renderToStaticMarkup(<App />);
};

describe("public console wiring", () => {
  it("puts five destinations in the rail, Missions first, with no mode switch", () => {
    const markup = render("#/overview");
    expect(markup).toMatch(/href="#\/shell">.*Missions.*href="#\/overview" aria-current="page">.*Overview.*href="#\/agents">.*Agents.*href="#\/settings">.*Settings/);
    const rail = /<nav aria-label="System">(.*?)<\/nav>/.exec(markup)![1]!;
    expect(rail.match(/class="os-nav"/g)).toHaveLength(5);
    for (const off of ["#/memory", "#/routing", "#/traces", "#/tools", "#/about"]) expect(rail).not.toContain(off);
    expect(markup).not.toContain("Mission mode");
    expect(markup).not.toContain("Operator mode");
    expect(markup).not.toContain("Shell mode");
  });
  it("renders Missions through the alias and the legacy route, rail and all", () => {
    for (const path of ["", "#/", "#/missions", "#/shell", "#/mission", "#/shell/AG-123", "#/mission/AG-123"]) {
      const markup = render(path);
      expect(markup).toContain('aria-label="Mission workspace"');
      expect(markup).toContain('href="#/shell" aria-current="page"');
      expect(markup).toContain('aria-label="System"');
      expect(markup).not.toContain("Operator mode");
    }
  });
  it("has no More menu and marks Settings while a page behind it is open", () => {
    expect(render("#/overview")).not.toContain("os-nav-more");
    for (const path of ["#/settings", "#/tools", "#/memory", "#/about"]) expect(render(path)).toContain('href="#/settings" aria-current="page"');
    expect(render("#/tools")).toContain("<strong>Tools</strong>");
    expect(render("#/missions/AG-123")).toContain('href="#/shell" aria-current="page"');
  });
  it("renders a real Settings page, not the planned-integration placeholder", () => {
    const markup = render("#/settings");
    expect(markup).toContain('aria-label="Settings"');
    expect(markup).toContain("More pages");
    expect(markup).not.toContain("Planned integration");
  });
  it("rejects malformed mission alias IDs", () => {
    for (const path of ["#/mission/..", "#/mission/a%2Fb"]) {
      expect(render(path)).toContain("Page unavailable");
    }
  });
  it("gives the Overview one header switch, Summary first, and no composer", () => {
    const markup = render("#/overview");
    const head = /<div class="board-head overview-head">(.*?)<\/div><\/div><\/div>/.exec(markup)![1]!;
    expect(head).toContain("<h1>Overview</h1>");
    expect(head).toMatch(/role="group" aria-label="Overview view">.*aria-pressed="true">Summary<.*aria-pressed="false">Processes<.*aria-pressed="false">Map</);
    expect(head).toContain(">New mission</button>");
    // The old topbar toggle and the Overview composer are gone; Missions keeps its composer.
    expect(markup).not.toContain(">Orbit</button>");
    expect(markup).not.toContain('aria-label="Mission shell"');
    expect(markup).not.toContain("Show diagnostics");
    expect(markup.match(/What should Agentic OS do\?/g)).toHaveLength(1);
    expect(render("#/shell")).not.toContain('aria-label="Overview view"');
  });
});
