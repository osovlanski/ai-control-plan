import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { MissionPreview } from "./api.js";
import { composerKey, FINISHED_STATES, initialRepo, lostRepo, mentionDecision, parseMention, questionRepo, repoChoices, repoLabel, sandboxedOnMainUser, sendDecision, sendsAsAgentUser, startKeyFor, threadRepo } from "./chat-send.js";
import { RouteChip } from "./shell/RouteChip.js";

const DIGEST = `sha256:${"a".repeat(64)}`;
const candidates = [{ assistantId: "personal-claude", passedFilters: true, filterFailures: [] as string[] }];
const previewed = (over: { chosen?: string | null; digest?: string | null; billing?: string; estimated?: string | null; composer?: false; candidates?: typeof candidates } = {}) => {
  const { chosen = "personal-claude", digest = DIGEST, billing = "subscription", estimated = "personal-claude" } = over;
  return {
    explanation: { chosen: chosen ?? undefined, ruleFired: "auto: most headroom", candidates: over.candidates ?? candidates },
    composition: over.composer === false ? null : { compositionDigest: digest },
    estimate: { routing: { chosen: estimated, ruleFired: "auto", whatIf: false }, estimate: { spend: { billing } } },
  } as unknown as MissionPreview;
};

describe("sendDecision (D2 defaults)", () => {
  it("starts a confirmable subscription route, confirming exactly the previewed agent and digest", () => {
    expect(sendDecision(previewed())).toEqual({ kind: "start", confirm: { assistantId: "personal-claude", compositionDigest: DIGEST } });
    expect(sendDecision(previewed({ billing: "none" })).kind).toBe("start");
  });
  it("stops at the preview for metered API spend and unknown billing", () => {
    const paid = sendDecision(previewed({ billing: "api" }));
    expect(paid.kind === "preview" && paid.reason).toMatch(/billed per use/);
    expect(sendDecision(previewed({ billing: "unknown" })).kind).toBe("preview");
  });
  it("stops at the preview when nothing can be confirmed", () => {
    expect(sendDecision(previewed({ chosen: null })).kind).toBe("preview");
    expect(sendDecision(previewed({ digest: null })).kind).toBe("preview");
    expect(sendDecision(previewed({ composer: false })).kind).toBe("preview");
  });
  it("stops when the estimate is for another agent", () => {
    const other = sendDecision(previewed({ estimated: "personal-codex" }));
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
  it("offers the place for questions as no repository, never as one more choice to understand", () => {
    const allowlist = ["/r/one", "/var/lib/aos/repos/chat"];
    expect(questionRepo(allowlist)).toBe("/var/lib/aos/repos/chat");
    expect(questionRepo(["one", "chat"])).toBe("chat");
    expect(questionRepo(["/r/one"])).toBeUndefined();
    expect(repoChoices(allowlist, "")).toEqual(["/r/one"]);
    expect(initialRepo(allowlist, "/var/lib/aos/repos/chat")).toBe("");
    expect(threadRepo(["one", "chat"], "/var/lib/aos/repos/chat")).toBe("");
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

describe("parseMention (phase 3)", () => {
  const agents = [
    { id: "personal-claude", provider: "anthropic", enabled: true },
    { id: "personal-codex", provider: "openai", enabled: true },
    { id: "jev-openrouter", provider: "openrouter", enabled: true },
    { id: "work-claude", provider: "anthropic", enabled: false },
  ];
  it("resolves a leading alias to the one enabled assistant of that provider and strips it", () => {
    expect(parseMention("@claude fix the parser", agents)).toEqual({ kind: "agent", goal: "fix the parser", assistantId: "personal-claude", mention: "claude" });
    expect(parseMention("  @Codex\nreview this", agents)).toMatchObject({ kind: "agent", goal: "review this", assistantId: "personal-codex" });
  });
  it("takes an exact id, even a disabled one, so the plane can say why it cannot run", () => {
    expect(parseMention("@work-claude tidy up", agents)).toMatchObject({ kind: "agent", assistantId: "work-claude" });
    expect(parseMention("@jev-openrouter tidy up", agents)).toMatchObject({ kind: "agent", assistantId: "jev-openrouter" });
  });
  it("never maps codex to the metered OpenRouter runtime", () => {
    const onlyMetered = [{ id: "jev-openrouter", provider: "openrouter", enabled: true }];
    expect(parseMention("@codex go", onlyMetered).kind).toBe("error");
  });
  it("refuses unknown, ambiguous and empty mentions before any request", () => {
    expect(parseMention("@gemini go", agents)).toMatchObject({ kind: "error", message: expect.stringContaining("No agent is called @gemini") });
    const two = [...agents, { id: "second-claude", provider: "anthropic", enabled: true }];
    expect(parseMention("@claude go", two)).toMatchObject({ kind: "error", message: expect.stringContaining("personal-claude and second-claude") });
    expect(parseMention("@claude", agents)).toMatchObject({ kind: "error", message: expect.stringContaining("after the mention") });
  });
  it("leaves text without a leading mention alone", () => {
    expect(parseMention("email @claude later", agents)).toEqual({ kind: "none", goal: "email @claude later" });
    expect(parseMention("plain goal", agents)).toEqual({ kind: "none", goal: "plain goal" });
  });
});

describe("mentionDecision (phase 3)", () => {
  it("passes a proposal that chose the requested agent on to the normal guard", () => {
    expect(mentionDecision("personal-claude", previewed().explanation)).toBeUndefined();
  });
  it("stops at the preview with the plane's filter reason when the requested agent was not chosen", () => {
    const refused = mentionDecision("personal-codex", previewed({ chosen: null, candidates: [
      { assistantId: "personal-claude", passedFilters: true, filterFailures: [] },
      { assistantId: "personal-codex", passedFilters: false, filterFailures: ["cannot launch as the agent user"] },
    ] }).explanation);
    expect(refused).toMatchObject({ kind: "preview" });
    expect(refused?.kind === "preview" && refused.reason).toMatch(/You asked for personal-codex.*cannot launch as the agent user.*no other agent was used/);
  });
});

describe("sendsAsAgentUser", () => {
  const harness = { provisioningContractVersion: "codex-profile-v1", agentUser: false };
  const target = (id: string, provider: string, manifest: Parameters<typeof sandboxedOnMainUser>[0]["manifest"]) =>
    ({ id, provider, enabled: true, ownSandbox: sandboxedOnMainUser({ provider, manifest }) });
  const agents = [
    target("claude", "anthropic", { harness: { agentUser: true } }),
    target("codex-full", "openai", { harness }),
    target("codex-review", "openai", { harness: { agentUser: false } }),
    target("codex-agent", "openai", { harness: { ...harness, agentUser: true } }),
    target("unread", "openai", null),
    target("imitation", "fake", { harness }),
  ];
  it("makes one exception: a named Codex with its own sandbox that the agent user cannot run", () => {
    expect(agents.filter(a => !sendsAsAgentUser(true, a.id, agents)).map(a => a.id)).toEqual(["codex-full"]);
  });
  it("keeps automatic routing and an unknown agent on the agent user", () => {
    expect(sendsAsAgentUser(true, "", agents)).toBe(true);
    expect(sendsAsAgentUser(true, "gone", agents)).toBe(true);
  });
  it("asks for nothing where the workspace has no agent user", () => {
    expect(sendsAsAgentUser(false, "claude", agents)).toBe(false);
  });
});

describe("threadRepo (phase 1)", () => {
  it("keeps the chat's own repository when it is still allowlisted, by path or by a unique alias", () => {
    expect(threadRepo(["/w/ai-control-plan", "/w/cockpit"], "/w/cockpit")).toBe("/w/cockpit");
    expect(threadRepo(["ai-control-plan", "cockpit"], "/home/u/workspace/cockpit")).toBe("cockpit");
  });
  it("answers no repository rather than guess: gone, ambiguous, or a root with none", () => {
    expect(threadRepo(["/w/other"], "/w/cockpit")).toBe("");
    expect(threadRepo(["/a/cockpit", "/b/cockpit"], "/c/cockpit")).toBe("");
    expect(threadRepo(["/w/cockpit"], null)).toBe("");
  });
  it("tells a chat that lost its repository from one that never had any", () => {
    expect(lostRepo(["/w/other", "/w/chat"], "/w/cockpit")).toBe(true);
    expect(lostRepo(["/w/cockpit", "/w/chat"], "/w/cockpit")).toBe(false);
    expect(lostRepo(["one", "chat"], "/w/chat")).toBe(false);
    expect(lostRepo(["/w/other"], null)).toBe(false);
  });
  it("treats only completed, failed and cancelled missions as finished", () => {
    expect([...FINISHED_STATES].sort()).toEqual(["CANCELLED", "COMPLETED", "FAILED"]);
    expect(FINISHED_STATES.has("WAITING_INPUT")).toBe(false);
  });
});
