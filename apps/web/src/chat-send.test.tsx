import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { TaskEstimate, TaskProposal } from "./api.js";
import { composerKey, initialRepo, repoChoices, repoLabel, sendDecision, startKeyFor } from "./chat-send.js";
import { RouteChip } from "./shell/RouteChip.js";

const DIGEST = `sha256:${"a".repeat(64)}`;
const proposal = (over: Partial<TaskProposal> = {}): TaskProposal => ({
  eligible: true, assistantId: "personal-claude", ruleFired: "auto: most headroom", summary: "",
  candidates: [{ assistantId: "personal-claude", passedFilters: true, filterFailures: [] }], compositionDigest: DIGEST, ...over,
});
const estimate = (billing: string, chosen: string | null = "personal-claude") =>
  ({ routing: { chosen, ruleFired: "auto", whatIf: false }, estimate: { spend: { billing } } }) as unknown as TaskEstimate;

describe("sendDecision (D2 defaults)", () => {
  it("starts a confirmable subscription route, confirming exactly the proposed agent and digest", () => {
    expect(sendDecision(proposal(), estimate("subscription"))).toEqual({ kind: "start", confirm: { assistantId: "personal-claude", compositionDigest: DIGEST } });
    expect(sendDecision(proposal(), estimate("none")).kind).toBe("start");
  });
  it("stops at the preview for metered API spend and unknown billing", () => {
    const paid = sendDecision(proposal(), estimate("api"));
    expect(paid).toMatchObject({ kind: "preview" });
    expect(paid.kind === "preview" && paid.reason).toMatch(/billed per use/);
    expect(sendDecision(proposal(), estimate("unknown")).kind).toBe("preview");
  });
  it("stops at the preview when nothing can be confirmed", () => {
    expect(sendDecision(undefined, undefined).kind).toBe("preview");
    expect(sendDecision(proposal({ eligible: false, assistantId: null }), undefined).kind).toBe("preview");
    expect(sendDecision(proposal({ compositionDigest: null }), estimate("subscription")).kind).toBe("preview");
  });
  it("fails closed when the estimate is unreadable or routes elsewhere", () => {
    expect(sendDecision(proposal(), new Error("429")).kind).toBe("preview");
    expect(sendDecision(proposal(), undefined).kind).toBe("preview");
    const other = sendDecision(proposal(), estimate("subscription", "personal-codex"));
    expect(other.kind === "preview" && other.reason).toMatch(/personal-codex, not personal-claude/);
  });
});

describe("composer keys (D1 defaults)", () => {
  const key = (over: Partial<Parameters<typeof composerKey>[0]> = {}) => composerKey({ key: "Enter", shiftKey: false, ctrlKey: false, metaKey: false, ...over });
  it("Enter sends, Shift+Enter is a new line, Ctrl/⌘+Enter previews", () => {
    expect(key()).toBe("send");
    expect(key({ shiftKey: true })).toBe("newline");
    expect(key({ ctrlKey: true })).toBe("preview");
    expect(key({ metaKey: true })).toBe("preview");
  });
  it("never sends while an input method is composing, or on other keys", () => {
    expect(key({ isComposing: true })).toBe("none");
    expect(key({ key: "a" })).toBe("none");
  });
});

describe("repository choices", () => {
  it("remembers a repository only while the plane still allows it", () => {
    expect(initialRepo(["/r/one", "/r/two"], "/r/two")).toBe("/r/two");
    expect(initialRepo(["/r/one", "/r/two"], "/r/gone")).toBe("");
    expect(initialRepo(["/r/only"], null)).toBe("");
    expect(initialRepo([], null)).toBe("");
  });
  it("keeps a typed path visible and names entries briefly", () => {
    expect(repoChoices(["/r/one"], "/elsewhere")).toEqual(["/r/one", "/elsewhere"]);
    expect(repoChoices(["/r/one"], "/r/one")).toEqual(["/r/one"]);
    expect(repoLabel("/srv/repos/ai-control-plan/")).toBe("ai-control-plan");
    expect(repoLabel("dogfood")).toBe("dogfood");
  });
  it("derives one start key per send", () => {
    expect(startKeyFor("0f4c1f5e-0000-4000-8000-000000000000")).toMatch(/^[A-Za-z0-9._:-]{16,128}$/);
  });
});

describe("RouteChip", () => {
  it("names the agent and rule, and says when there was only one candidate", () => {
    const html = renderToStaticMarkup(<RouteChip route={{ chosen: "personal-claude", explanation: {
      ruleFired: "auto: most headroom", candidates: [
        { assistantId: "personal-claude", passedFilters: true, filterFailures: [] },
        { assistantId: "personal-codex", passedFilters: false, filterFailures: ["cannot launch as the agent user"] },
      ],
    } }} />);
    expect(html).toContain("personal-claude · auto: most headroom");
    expect(html).toContain("Only one agent passed every filter");
    expect(html).toContain("cannot launch as the agent user");
  });
  it("renders nothing without a routing decision", () => {
    expect(renderToStaticMarkup(<RouteChip route={undefined} />)).toBe("");
  });
});
