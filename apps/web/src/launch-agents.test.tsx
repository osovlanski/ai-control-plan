import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { cantRun } from "./launch-choice.js";
import { LaunchAgents, candidateRoom, leftText } from "./LaunchAgents.js";

const claude = { assistantId: "personal-claude", passedFilters: true, filterFailures: [], quota: { usedPercent: 38 } };
const codex = { assistantId: "personal-codex", passedFilters: true, filterFailures: [] };
const off = { assistantId: "work-claude", passedFilters: false, filterFailures: ["disabled by operator", "auth expired"] };
const explanation = { candidates: [off, claude, codex], ruleFired: "auto: most remaining quota", chosen: "personal-claude" };
const draw = (over: Partial<Parameters<typeof LaunchAgents>[0]> = {}) => renderToStaticMarkup(<LaunchAgents explanation={explanation} switches busy={false} onPick={() => {}} {...over} />);

describe("who else can take a mission", () => {
  it("says what each has left, and why one can't take it, in plain words", () => {
    const html = draw();
    expect(html).toContain("Suggested, 62% of its limit left");
    expect(html).toContain("You turned it off. Needs a new sign-in");
    expect(html.indexOf("personal-codex")).toBeLessThan(html.indexOf("work-claude"));
    expect(html).not.toContain("auth expired");
  });
  it("gives every agent the same row, and never a number for one that nobody read", () => {
    const html = draw();
    expect(html).toContain('aria-label="Choose personal-codex"');
    expect(html).not.toContain('aria-label="Choose personal-claude"');
    expect(html).not.toContain('aria-label="Choose work-claude"');
    expect(leftText(candidateRoom(undefined))).toBe("");
    expect(html).toContain("<p>Ready</p>");
  });
  it("offers the suggestion again after another one was chosen", () => {
    const html = draw({ target: "personal-codex" });
    expect(html).toContain('aria-label="Choose personal-claude"');
    expect(html).not.toContain('aria-label="Choose personal-codex"');
  });
  it("names a press that starts the mission", () => {
    expect(draw({ switches: false })).toContain('aria-label="Start with personal-codex"');
  });
  it("offers several at once only when several can take it, and says what they start with", () => {
    const parallel = { setup: "own" as const, onStart: () => {} };
    expect(draw({ parallel })).toContain("Or both at once");
    expect(draw({ parallel })).toContain("an equal share of the budget");
    expect(draw({ parallel: { ...parallel, setup: "none" } })).toContain("without added skills or tools");
    expect(draw({ parallel, explanation: { ...explanation, candidates: [claude, off] } })).not.toContain("Compare");
  });
});

describe("cantRun", () => {
  it("names the last of several limits, and keeps the words of a reason it does not know", () => {
    const soon = new Date(Date.now() + 60_000), later = new Date(Date.now() + 120_000);
    const time = later.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    expect(cantRun(`quota blocked: provider-reset until ${later.toISOString()} (weekly); provider-reset until ${soon.toISOString()} (five hours)`)).toContain(time);
    expect(cantRun("quota blocked: unknown until undefined (limit)")).toBe("Nothing left of its limit");
    expect(cantRun("a new rule of the plane")).toBe("A new rule of the plane");
  });
});
