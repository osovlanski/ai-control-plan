import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkConfig, configCheckMain } from "../src/bin/config-check.js";

let home: string;
let file: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "config-check-"));
  mkdirSync(join(home, "personal"));
  file = join(home, "personal", "config.yaml");
});
afterEach(() => rmSync(home, { recursive: true, force: true }));
const write = (yaml: string) => writeFileSync(file, yaml);
const snapshot = () => readdirSync(join(home, "personal")).sort();

describe("config:check", () => {
  it("passes a valid config and leaves the directory untouched", () => {
    write("workspace: personal\ndecisions:\n  readOnlyPass:\n    mode: shadow\n");
    const r = checkConfig(file);
    expect(r.problems).toEqual([]);
    expect(r.ok).toBe(true);
    expect(snapshot()).toEqual(["config.yaml"]); // no DB, no credential file, no default written
  });

  it("reports a duplicate top-level key with its line, not just the first boot error", () => {
    write("workspace: personal\ndecisions:\n  provider: rules\ndecisions:\n  provider: rules\n");
    const r = checkConfig(file);
    expect(r.ok).toBe(false);
    expect(r.problems.join("\n")).toMatch(/:4:1 DUPLICATE_KEY: Map keys must be unique/);
    expect(snapshot()).toEqual(["config.yaml"]);
  });

  it("refuses an invalid value with the config path of the problem", () => {
    write("workspace: personal\nfailover:\n  softThresholdPct: 500\n");
    const r = checkConfig(file);
    expect(r.ok).toBe(false);
    expect(r.problems.join("\n")).toContain("failover.softThresholdPct must be 1-100, got 500");
  });

  it("refuses decisions.readOnlyPass.mode: applied", () => {
    write("workspace: personal\ndecisions:\n  readOnlyPass:\n    mode: applied\n");
    const r = checkConfig(file);
    expect(r.ok).toBe(false);
    expect(r.problems.join("\n")).toContain("readOnlyPass.mode applied is not built");
  });

  it("runs the quota probe config check the server applies after load", () => {
    write("workspace: personal\nassistants:\n  claude:\n    provider: anthropic\n    options:\n      usageEndpoint: https://example.invalid/usage\n");
    const r = checkConfig(file);
    expect(r.ok).toBe(false);
    expect(r.problems.join("\n")).toContain("assistants.claude.options.usageEndpoint is refused");
  });

  it("never prints the value of a secret-looking key", () => {
    const fake = "FAKE-config-secret-not-real";
    write(`workspace: personal\nfailover:\n  softThresholdPct: 500\napiToken: ${fake}\nfailover2:\n  token: ${fake}\n`);
    const lines: string[] = [];
    expect(configCheckMain([file], {}, (s) => lines.push(s))).toBe(1);
    expect(lines.join("\n")).not.toContain(fake);
    const bad = checkConfig(file);
    expect(JSON.stringify(bad)).not.toContain(fake);
  });

  it("does not echo a YAML code frame", () => {
    const fake = "FAKE-frame-secret-not-real";
    write(`workspace: personal\nsecret: ${fake}\nsecret: ${fake}\n`);
    expect(JSON.stringify(checkConfig(file))).not.toContain(fake);
  });

  it("exits 2 on a usage error and 1 for a missing file", () => {
    expect(configCheckMain(["a", "b"], {}, () => undefined)).toBe(2);
    expect(configCheckMain([join(home, "personal", "missing", "config.yaml")], {}, () => undefined)).toBe(1);
  });

  it("resolves the default path from AGENT_PLANE_HOME and workspace", () => {
    write("workspace: personal\n");
    const lines: string[] = [];
    expect(configCheckMain([], { AGENT_PLANE_HOME: home }, (s) => lines.push(s))).toBe(0);
    expect(lines.join("\n")).toContain("config ok");
  });
});
