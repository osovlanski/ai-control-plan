import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { Snapshot } from "./useMissionSnapshot.js";

let snapshot: Snapshot | null = null;
let opened = false;
vi.mock("./useMissionSnapshot.js", () => ({ useMissionSnapshot: () => ({ snapshot, error: null }) }));
vi.mock("./overviewMode.js", () => ({ useMissionRecord: () => [opened, () => {}] }));
const { Inspector } = await import("./Inspector.js");

const at = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
function read(assistant: string, over: object = {}): Snapshot {
  const run = { id: "r1", assistant_id: assistant, started_at: at(14), ended_at: at(5), state: "COMPLETED", usage: { inputTokens: 1000, outputTokens: 200 },
    modelIdentity: { requestedSelector: "default", resolvedModelId: null, servingProvider: null } };
  return { detail: { id: "AG-1", goal: "Make both reports agree", state: "COMPLETED", runs: [run], schedulerEnabled: true, verification: null, ...over },
    events: [], routing: [{ chosen: assistant, at: at(15), explanation: { candidates: [{ assistantId: assistant, passedFilters: true, filterFailures: [] }], ruleFired: "auto: fixed order", chosen: assistant } }],
    assistants: [], sessions: [], scheduler: null, context: null, unavailable: [] } as unknown as Snapshot;
}
const task = { id: "AG-1", goal: "Make both reports agree", state: "COMPLETED", phase: null, profile: "auto", repoPath: null, createdAt: at(15), updatedAt: at(5) };
const draw = (s: Snapshot, state = "COMPLETED", record = false) => { snapshot = s; opened = record; return renderToStaticMarkup(<Inspector task={{ ...task, state } as never} onOpen={() => {}} />); };

describe("the selected mission beside Orbit", () => {
  it("says the same lines for Claude and for Codex", () => {
    const [claude, codex] = ["personal-claude", "personal-codex"].map(a => draw(read(a)).replaceAll(/Claude|Codex/g, "X"));
    expect(claude).toBe(codex);
    expect(claude).toContain("<h3>X</h3>");
    expect(claude).toContain("1.2k tokens");
  });
  it("keeps the record folded until it was opened, and ids only there", () => {
    const html = draw(read("personal-claude"));
    expect(html).toContain("The whole record");
    expect(html).not.toContain("personal-claude");
    expect(html).not.toContain("auto: fixed order");
    const full = draw(read("personal-claude"), "COMPLETED", true);
    for (const text of ["AG-1", "personal-claude", "auto: fixed order", ">Schedule<"]) expect(full).toContain(text);
  });
  it("puts a wait in one sentence with its buttons, and never offers them when nothing waits", () => {
    const wait = { kind: "time", state: "active", generation: 1, reason: "Run tonight", notBefore: new Date(Date.now() + 3_600_000).toISOString() };
    const html = draw(read("personal-claude", { state: "WAITING_RESOURCE", wait }), "WAITING_RESOURCE");
    expect(html).toContain("It continues");
    expect(html).toContain("Run now");
    expect(draw(read("personal-claude", { wait }))).not.toContain("Run now");
  });
});
