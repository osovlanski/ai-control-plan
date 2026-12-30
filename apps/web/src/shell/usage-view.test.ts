import { expect, it } from "vitest";
import { ApiError, type CockpitUsage } from "../api.js";
import { dayName, dayWords, findingWords, topOf, usageHeadline, usageTrouble } from "./usage-view.js";

const usage = (over: Partial<CockpitUsage> = {}): CockpitUsage => ({ checkedAt: "2026-12-30T08:00:00Z", days: [], missions: 18, outside: 7, atLeast: false, tools: [], findings: [], ...over });

it("says what ran, and never calls an unanswered part zero", () => {
  expect(usageHeadline(usage(), undefined)).toBe("18 missions, and 7 sessions outside.");
  expect(usageHeadline(usage({ missions: 1, outside: 0 }), undefined)).toBe("1 mission, and nothing outside.");
  expect(usageHeadline(usage({ missions: 0, outside: 0 }), undefined)).toBe("Nothing ran.");
  expect(usageHeadline(usage({ outside: null }), undefined)).toBe("18 missions ran.");
  expect(usageHeadline(usage({ outside: 200, atLeast: true }), undefined)).toBe("18 missions, and 200 or more sessions outside.");
  expect(usageHeadline(undefined, undefined)).toBe("Asking Cockpit");
  expect(dayWords({ date: "2026-12-30", missions: 0, outside: null })).toBe("No missions.");
  expect(dayWords({ date: "2026-12-30", missions: 2, outside: 1 })).toBe("2 missions, 1 session outside.");
});

it("tells a missing grant from a silent Cockpit", () => {
  const refused = new ApiError("telemetry.read required", 403, undefined, null), silent = new ApiError("no answer", 502, undefined, null);
  expect(usageHeadline(undefined, refused)).toBe("The numbers can’t be read.");
  expect(usageTrouble(refused)).toContain("Add telemetry.read to its grants");
  expect(usageHeadline(undefined, silent)).toBe("Cockpit does not answer.");
  expect(usageTrouble(silent)).toBeNull();
});

it("names a day as it came, in every time zone", () => {
  expect(dayName("2026-12-30", "2026-12-30", true)).toBe("Today");
  expect(dayName("2026-12-29", "2026-12-30", true)).toBe("Yesterday");
  expect(dayName("2026-12-17", "2026-12-30")).toBe("17 Dec");
  expect(dayName("2026-12-17", "2026-12-30", true)).toBe("Thursday 17 Dec");
});

it("does not let one mission fill the chart", () => {
  expect(topOf([{ date: "a", missions: 1, outside: null }])).toBe(4);
  expect(topOf([{ date: "a", missions: 5, outside: 4 }])).toBe(9);
});

it("says each finding in the plane's own words", () => {
  expect(findingWords({ kind: "repeats", n: 11, name: "shop" })).toEqual({ title: "A session in shop kept failing", text: "11 steps there failed or ran again. No other session had more." });
  expect(findingWords({ kind: "denied", n: 1 }).title).toBe("1 step was refused");
  expect(findingWords({ kind: "one-model", n: 88, name: "claude-opus-4" }).title).toBe("claude-opus-4 did 88% of the work");
  expect(findingWords({ kind: "unused-tools", n: 8 }).link).toEqual({ href: "#/tools", label: "Open Tools" });
});
