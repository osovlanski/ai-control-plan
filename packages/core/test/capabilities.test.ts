import { describe, expect, it } from "vitest";
import { capabilityGranted, DAILY_DRIVER_WRITE_CAPABILITIES } from "../src/contracts.js";

describe("narrow daily-driver write grants", () => {
  it("classifies route preview as an explicit write capability", () => {
    expect(DAILY_DRIVER_WRITE_CAPABILITIES).toContain("tasks.route");
  });
  it("keeps each write independent while legacy commands.write implies all of them", () => {
    for (const required of DAILY_DRIVER_WRITE_CAPABILITIES) {
      expect(capabilityGranted([required], required)).toBe(true);
      expect(capabilityGranted(["commands.write"], required)).toBe(true);
      for (const other of DAILY_DRIVER_WRITE_CAPABILITIES) {
        if (other !== required) expect(capabilityGranted([required], other)).toBe(false);
      }
    }
  });

  it("does not grant unrelated capabilities from a narrow write", () => {
    expect(capabilityGranted(["tasks.cancel"], "autopilot.operate")).toBe(false);
    expect(capabilityGranted(["approvals.respond"], "usage.write")).toBe(false);
    expect(capabilityGranted(["tasks.start"], "tasks.cancel")).toBe(false);
  });
});
