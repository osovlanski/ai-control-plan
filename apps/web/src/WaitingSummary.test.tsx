import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { TaskWait } from "./api.js";
import { waitLine } from "./orbital.js";
import { WaitingSummary } from "./WaitingSummary.js";

const now = new Date("2030-01-01T10:00:00");
const wait = (over: Partial<TaskWait> = {}): TaskWait => ({ generation: 1, state: "active", kind: "time", reason: "Run tonight", notBefore: new Date("2030-01-01T22:00:00").toISOString(), ...over });
const block = (assistantId: string) => ({ assistantId, reason: "usage limit reached", kind: "provider-reset", source: "run-event", observedAt: "2030-01-01T09:00:00Z", resetProvenance: "provider", scope: { bucket: "five_hour" } });
const line = (w: TaskWait, options = {}) => { const { lead, rest } = waitLine(w, options, now); return `${lead} ${rest}`.trim(); };

describe("why a mission waits", () => {
  it("says it in a sentence for every kind of wait, and never shows a code", () => {
    expect(line(wait())).toMatch(/^It starts at 10:00\sPM\. Run tonight\.$/);
    expect(line(wait(), { started: true })).toMatch(/^It continues at 10:00\sPM\./);
    expect(line(wait({ reason: "no_candidate" }))).not.toContain("no_candidate");
    expect(line(wait({ notBefore: now.toISOString(), reason: "x" }))).toBe("It should start any minute.");
    expect(line(wait({ kind: "dependency", dependsOn: ["a"] }))).toBe("It waits for another mission to finish. It starts by itself after that.");
    expect(line(wait({ kind: "dependency", dependsOn: ["a", "b"] }))).toContain("2 other missions");
    expect(line(wait({ kind: "resource" }), { resourceWait: { queuePosition: 3, blockedBy: "capacity" } })).toBe("It waits for a free place to run. 2 missions are ahead of it.");
    expect(line(wait({ kind: "resource" }), { resourceWait: { queuePosition: 1, blockedBy: "capacity" } })).toBe("It waits for a free place to run. It starts by itself when one is free.");
    expect(line(wait({ kind: "resource" }), { resourceWait: { queuePosition: 0, blockedBy: "undeclared" } })).toContain("needs you");
  });
  it("names the agents at a limit the same way for each of them", () => {
    expect(line(wait({ kind: "quota", blockers: [block("personal-codex")] }))).toMatch(/^Codex is at its limit\. It continues by itself at/);
    expect(line(wait({ kind: "quota", blockers: [block("personal-claude")] }))).toMatch(/^Claude is at its limit\. It continues by itself at/);
  });
  it("promises nothing while scheduling is off", () => {
    for (const w of [wait(), wait({ kind: "dependency", dependsOn: ["a"] }), wait({ kind: "resource" }), wait({ kind: "quota", blockers: [block("codex")] })]) expect(line(w, { enabled: false })).toContain("Scheduling is off");
  });
  it("leads to the mission it waits for, and keeps the record folded", () => {
    const html = renderToStaticMarkup(<WaitingSummary wait={wait({ kind: "dependency", reason: "dependency: AG-7", dependsOn: ["AG-7"] })} enabled><button>Run now</button></WaitingSummary>);
    expect(html).toContain('href="#/missions/AG-7"');
    expect(html).toContain("Run now");
    expect(html).toContain("What was recorded");
    expect(html).not.toContain("dependency: AG-7");
  });
});
