import { describe, expect, it, vi } from "vitest";
import { syncAttentionBadge, titleWithCount, watchTitleCount } from "./badge.js";

describe("app icon badge", () => {
  it("sets the badge for a positive count and clears it at zero", () => {
    const nav = { setAppBadge: vi.fn(async () => undefined), clearAppBadge: vi.fn(async () => undefined) };
    syncAttentionBadge(3, nav);
    expect(nav.setAppBadge).toHaveBeenCalledWith(3);
    syncAttentionBadge(0, nav);
    expect(nav.clearAppBadge).toHaveBeenCalledTimes(1);
    expect(nav.setAppBadge).toHaveBeenCalledTimes(1);
  });

  it("does nothing where the Badging API is missing", () => {
    expect(() => syncAttentionBadge(2, {})).not.toThrow();
    expect(() => syncAttentionBadge(0, {})).not.toThrow();
  });

  it("swallows a throwing or rejecting implementation", async () => {
    const throwing = { setAppBadge: () => { throw new Error("denied"); }, clearAppBadge: () => { throw new Error("denied"); } };
    expect(() => syncAttentionBadge(1, throwing)).not.toThrow();
    expect(() => syncAttentionBadge(0, throwing)).not.toThrow();
    const rejecting = { setAppBadge: vi.fn(() => Promise.reject(new Error("NotAllowedError"))) };
    expect(() => syncAttentionBadge(1, rejecting)).not.toThrow();
    await Promise.resolve();
  });

  it("treats a bad count as zero", () => {
    const nav = { setAppBadge: vi.fn(async () => undefined), clearAppBadge: vi.fn(async () => undefined) };
    syncAttentionBadge(Number.NaN, nav);
    syncAttentionBadge(-2, nav);
    expect(nav.setAppBadge).not.toHaveBeenCalled();
    expect(nav.clearAppBadge).toHaveBeenCalledTimes(2);
  });
});

describe("title count", () => {
  it("prefixes a positive count and removes it at zero", () => {
    expect(titleWithCount("Missions · Agentic OS", 2)).toBe("(2) Missions · Agentic OS");
    expect(titleWithCount("(2) Missions · Agentic OS", 5)).toBe("(5) Missions · Agentic OS");
    expect(titleWithCount("(2) Missions · Agentic OS", 0)).toBe("Missions · Agentic OS");
    expect(titleWithCount("Missions · Agentic OS", 0)).toBe("Missions · Agentic OS");
  });

  it("only strips a leading count, not one inside a title", () => {
    expect(titleWithCount("Fix (3) bugs · Agentic OS", 0)).toBe("Fix (3) bugs · Agentic OS");
  });

  it("applies on watch and removes on cleanup", () => {
    const doc = { title: "Overview · Agentic OS", querySelector: () => null };
    const stop = watchTitleCount(4, doc);
    expect(doc.title).toBe("(4) Overview · Agentic OS");
    stop();
    expect(doc.title).toBe("Overview · Agentic OS");
  });
});
