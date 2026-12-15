import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ApplicationWorkspace } from "./ApplicationWorkspace.js";
import type { Application } from "./routes.js";

const TABLE: Array<[Application, string, string]> = [
  ["memory", "Open Overview", "#/overview"],
  ["routing", "Preview a mission route", "#/shell"],
  ["traces", "Choose a mission to trace", "#/shell"],
  ["tools", "Inspect agent capabilities", "#/agents"],
  ["settings", "Open Overview", "#/overview"],
];

describe("system screen action buttons", () => {
  it.each(TABLE)("%s action matches its destination", (screen, label, href) => {
    const html = renderToStaticMarkup(<ApplicationWorkspace screen={screen} workspace={null} />);
    expect(html).toContain(`<a class="btn" href="${href}">${label}</a>`);
    expect(html).not.toContain("↗");
  });
});
