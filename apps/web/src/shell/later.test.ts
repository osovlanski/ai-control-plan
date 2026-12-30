import { describe, expect, it } from "vitest";
import { laterChoices, nextHour, pickedTime, returnsAt } from "./later.js";

const choices = (now: string) => Object.fromEntries(laterChoices(new Date(now)).map(c => [c.label, c.at]));

describe("Later, in Israel time", () => {
  it("offers this evening, tomorrow morning and Sunday morning", () => {
    // A Wednesday, 14:00 in Israel.
    expect(choices("2026-12-30T12:00:00Z")).toEqual({
      "This evening": "2026-12-30T16:00:00.000Z", "Tomorrow morning": "2026-12-31T06:00:00.000Z", "Next week": "2027-01-03T06:00:00.000Z",
    });
  });
  it("leaves out an evening that is here, and a next week that is tomorrow", () => {
    expect(Object.keys(choices("2026-12-30T15:45:00Z"))).toEqual(["Tomorrow morning", "Next week"]);
    expect(Object.keys(choices("2027-01-02T09:00:00Z"))).toEqual(["This evening", "Tomorrow morning"]); // Saturday
    expect(choices("2027-01-03T09:00:00Z")["Next week"]).toBe("2027-01-10T06:00:00.000Z"); // Sunday
  });
  it("after midnight still offers the morning that comes", () => {
    expect(choices("2026-12-30T23:30:00Z")).toMatchObject({ "This morning": "2026-12-31T06:00:00.000Z", "Tomorrow morning": "2027-01-01T06:00:00.000Z" });
  });
  it("is 08:00 there in summer and across a clock change", () => {
    expect(choices("2026-07-01T12:00:00Z")["Tomorrow morning"]).toBe("2026-07-02T05:00:00.000Z");
    expect(choices("2026-03-26T12:00:00Z")["Tomorrow morning"]).toBe("2026-03-27T05:00:00.000Z");
    expect(choices("2026-10-24T12:00:00Z")["Tomorrow morning"]).toBe("2026-10-25T06:00:00.000Z");
  });
  it("reads a picked time as Israel time, and takes only one to come within a year", () => {
    const now = new Date("2026-12-30T12:00:00Z");
    expect(pickedTime("2026-12-30T16:30", now)).toBe("2026-12-30T14:30:00.000Z");
    expect(pickedTime("2027-07-01T09:00", now)).toBe("2027-07-01T06:00:00.000Z");
    for (const bad of ["", "2026-12-30T13:59", "2028-01-01T00:00", "soon"]) expect(pickedTime(bad, now)).toBeNull();
    expect(nextHour(now)).toBe("2026-12-30T15:00");
    expect(nextHour(new Date("2026-12-30T12:01:00Z"))).toBe("2026-12-30T16:00");
  });
  it("says when it returns: today, a day, and the date once a day could mean two", () => {
    const now = new Date("2026-12-30T12:00:00Z");
    expect(["2026-12-30T16:00:00Z", "2026-12-31T06:00:00Z", "2027-01-05T06:00:00Z", "2027-01-14T06:00:00Z"].map(at => returnsAt(at, now)))
      .toEqual(["today 18:00", "Thu 08:00", "Tue 08:00", "Thu 14 Jan 08:00"]);
  });
});
