import { describe, expect, it } from "vitest";
import { BUILD_META_NAME } from "../../build-stamp.js";
import { BUILD_META, isNewBuild, workerLocation } from "./register.js";

describe("installable app registration", () => {
  it("reads the same build stamp meta that build-stamp.ts writes", () => {
    expect(BUILD_META).toBe(BUILD_META_NAME);
  });

  it("announces a new version only when both stamps are known and differ", () => {
    const a = "a".repeat(40);
    const b = "b".repeat(40);
    expect(isNewBuild(a, { commit: b })).toBe(true);
    expect(isNewBuild(a, { commit: a })).toBe(false);
    expect(isNewBuild(a, { commit: "unknown" })).toBe(false);
    expect(isNewBuild("unknown", { commit: b })).toBe(false);
    expect(isNewBuild(null, { commit: b })).toBe(false);
    expect(isNewBuild(a, null)).toBe(false);
    expect(isNewBuild(a, "<!doctype html>")).toBe(false);
    expect(isNewBuild(a, { commit: 7 })).toBe(false);
  });

  it("puts the worker at the app base with the base as its scope", () => {
    expect(workerLocation("/")).toEqual({ script: "/sw.js", scope: "/" });
    expect(workerLocation("/web/")).toEqual({ script: "/web/sw.js", scope: "/web/" });
    expect(workerLocation("/web")).toEqual({ script: "/web/sw.js", scope: "/web/" });
  });
});
