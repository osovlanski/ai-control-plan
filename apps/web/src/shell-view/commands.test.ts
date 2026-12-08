import { describe, expect, it } from "vitest";
import { completeShellInput, parseShellInput, SHELL_COMMANDS } from "./commands.js";

describe("Web shell command contract", () => {
  it("keeps plain text as a mission goal", () => {
    expect(parseShellInput("  Fix the scheduler retry edge case  ")).toEqual({ kind: "goal", goal: "Fix the scheduler retry edge case" });
  });

  it("recognizes only the documented task/read and bounded action commands", () => {
    expect(parseShellInput(":status")).toEqual({ kind: "command", command: { kind: "status" } });
    expect(parseShellInput(":task ls")).toEqual({ kind: "command", command: { kind: "list" } });
    expect(parseShellInput(":task show task-123")).toEqual({ kind: "command", command: { kind: "show", id: "task-123" } });
    expect(parseShellInput(":task new Repair the scheduler")).toEqual({ kind: "command", command: { kind: "new", goal: "Repair the scheduler" } });
    expect(parseShellInput(":task route Repair the scheduler")).toEqual({ kind: "command", command: { kind: "route", goal: "Repair the scheduler" } });
    expect(parseShellInput(":task deny")).toEqual({ kind: "command", command: { kind: "deny" } });
    expect(parseShellInput(":task stop")).toEqual({ kind: "command", command: { kind: "stop" } });
  });

  it("fails unsupported commands closed and performs no implicit goal conversion", () => {
    expect(parseShellInput(":ssh host")).toMatchObject({ kind: "invalid" });
    expect(parseShellInput(":task start task-123")).toMatchObject({ kind: "invalid" });
    expect(parseShellInput(":task show")).toMatchObject({ kind: "invalid" });
  });

  it("completes only colon command prefixes", () => {
    expect(completeShellInput(":st")).toBe(":status");
    expect(completeShellInput(":task ap")).toBe(":task approve");
    expect(completeShellInput(":task new")).toBeNull();
    expect(completeShellInput("fix the task")).toBeNull();
    expect(completeShellInput(":ssh")).toBeNull();
  });

  it("declares bounded capabilities for mutations and keeps all entries descriptive", () => {
    expect(SHELL_COMMANDS.every(command => command.description.length > 0 && command.usage.startsWith(":"))).toBe(true);
    expect(SHELL_COMMANDS.find(command => command.name === ":task approve")?.capabilities).toEqual(["approvals.respond"]);
    expect(SHELL_COMMANDS.find(command => command.name === ":task stop")?.capabilities).toEqual(["tasks.cancel"]);
    expect(SHELL_COMMANDS.filter(command => command.mutation).every(command => command.capabilities.length > 0)).toBe(true);
  });
});
