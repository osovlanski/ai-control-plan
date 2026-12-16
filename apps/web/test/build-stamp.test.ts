// Build stamp (deploy pipeline design section 6.6 step 3): the commit a web build records.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { BUILD_STAMP_SCHEMA, readBuildStamp } from "../build-stamp";

const here = path.dirname(new URL(import.meta.url).pathname);
const outside = mkdtempSync(path.join(tmpdir(), "build-stamp-"));
afterAll(() => rmSync(outside, { recursive: true, force: true }));
const now = new Date("2026-12-16T08:00:00.000Z");

describe("readBuildStamp", () => {
  it("records this checkout's HEAD and whether the tree is dirty", () => {
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: here, encoding: "utf8" }).trim();
    const stamp = readBuildStamp(here, {}, now);
    expect(stamp).toMatchObject({ schema: BUILD_STAMP_SCHEMA, commit: head, builtAt: "2026-12-16T08:00:00.000Z" });
    expect(typeof stamp.dirty).toBe("boolean");
  });

  it("outside a git checkout the commit is unknown, never a guess", () => {
    expect(readBuildStamp(outside, {}, now)).toMatchObject({ commit: "unknown", dirty: null });
  });

  it("AGENT_PLANE_BUILD_SHA overrides; dirty is then unknown unless it equals HEAD", () => {
    const sha = "a".repeat(40);
    expect(readBuildStamp(outside, { AGENT_PLANE_BUILD_SHA: sha }, now)).toMatchObject({ commit: sha, dirty: null });
  });

  it.each([["abc"], ["A".repeat(40)], ["g".repeat(40)]])("rejects a malformed AGENT_PLANE_BUILD_SHA %s", (sha) => {
    expect(() => readBuildStamp(outside, { AGENT_PLANE_BUILD_SHA: sha }, now)).toThrow(/40-character/);
  });
});
