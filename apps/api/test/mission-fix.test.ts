/** What a try to fix a failed check is given: the end of its log, read only from where GitHub keeps logs (API 2.85). */
import { describe, expect, it } from "vitest";
import { endOfLog, readJobLog, type LogFetch } from "../src/modules/mission-fix.js";

describe("the log of a check", () => {
  it("keeps the end, up to the last error", () => {
    expect(endOfLog("a\n##[error]one\nb\n##[error]two\nPost job cleanup.\n")).toBe("a\n##[error]one\nb\n##[error]two");
    expect(endOfLog(`${"x\n".repeat(500)}last`).split("\n")).toHaveLength(200);
    expect(endOfLog("y".repeat(50_000)).length).toBeLessThanOrEqual(12_001);
  });
  it("follows GitHub's answer only to where GitHub keeps logs", async () => {
    const asked: string[] = [];
    const to = (location: string): LogFetch => async (url) => { asked.push(url); return { status: 302, headers: { get: () => location }, body: null }; };
    for (const bad of ["http://x.blob.core.windows.net/a", "https://127.0.0.1/a", "https://blob.core.windows.net.example.com/a"]) expect(await readJobLog("osovlanski/demo", 7, "FAKE-token-not-real", to(bad))).toBeNull();
    expect(asked.every((u) => u.startsWith("https://api.github.com/"))).toBe(true);
  });
});
