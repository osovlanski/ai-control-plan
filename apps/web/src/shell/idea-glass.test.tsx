import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { MISSION_IDEA_STAGES } from "@agent-plane/core";
import { ideaLook, ideasHeadline, NEXT_STAGE } from "./idea-glass.js";
import { MissionIdeas } from "./MissionIdeas.js";

const at = (...stages: (typeof MISSION_IDEA_STAGES)[number][]) => stages.map(stage => ({ stage }));

describe("the ideas headline", () => {
  it("counts what is ready, and a failed read is not an empty page", () => {
    expect(ideasHeadline(null, false)).toBe("Mission ideas");
    expect(ideasHeadline(null, true)).toBe("Ideas can’t be read.");
    expect(ideasHeadline([], false)).toBe("No ideas yet.");
    expect(ideasHeadline(at("idea", "needs_clarification"), false)).toBe("Nothing is ready yet.");
    expect(ideasHeadline(at("idea", "ready_to_plan"), false)).toBe("One idea is ready.");
    expect(ideasHeadline(at("ready_to_plan", "ready_to_plan"), false)).toBe("Two ideas are ready.");
    expect(ideasHeadline(at(...Array<"ready_to_plan">(12).fill("ready_to_plan")), false)).toBe("12 ideas are ready.");
  });
});

describe("an idea's drop", () => {
  it("moves one stage at a time and stops when it is ready", () => {
    expect(NEXT_STAGE.idea?.stage).toBe("needs_clarification");
    expect(NEXT_STAGE.needs_clarification?.stage).toBe("ready_to_plan");
    expect(NEXT_STAGE.ready_to_plan).toBeNull();
  });
  it("keeps its picture, and ids share the four out", () => {
    const id = "0f6b1c21-1111-4222-8333-100000000007";
    expect(ideaLook(id)).toEqual(ideaLook(id));
    const looks = new Set(["a", "b", "c", "d"].map(end => JSON.stringify(ideaLook(id + end))));
    expect(looks.size).toBe(4);
  });
  it("opens while the ideas are still being read, and never says there are none", () => {
    const html = renderToStaticMarkup(<MissionIdeas onOpenInShell={() => "opened"} />);
    expect(html).toContain("Loading ideas…");
    expect(html).not.toContain("No ideas yet.");
  });
});
