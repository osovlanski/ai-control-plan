import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { approvalGrantKey, grantKind } from "../../src/modules/harness/approval-memory.js";

let root: string;
let wt: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "grant-")));
  wt = join(root, "wt");
  mkdirSync(join(wt, ".git", "hooks"), { recursive: true });
  mkdirSync(join(wt, "src"));
  mkdirSync(join(root, "other"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const bash = (command: string, more: Record<string, unknown> = {}) => approvalGrantKey({ tool: "Bash", input: { command, ...more } }, wt);
const edit = (file_path: string, tool = "Edit") => approvalGrantKey({ tool, input: { file_path } }, wt);

describe("what \"always\" may cover", () => {
  it("is the exact same command: another word, flag or input field is another key", () => {
    const key = bash("npm test")!;
    expect(grantKind(key)).toBe("command");
    expect(bash("npm test", { description: "Run it again" })).toBe(key); // the agent's own words about it do not count
    for (const other of [bash("npm test "), bash("npm test && ls"), bash("npm test", { run_in_background: true }), bash("npm test", { dangerouslyDisableSandbox: true })]) {
      expect(other).toBeDefined();
      expect(other).not.toBe(key);
    }
    expect(bash("npm test", { timeout: 1, run_in_background: true })).toBe(bash("npm test", { run_in_background: true, timeout: 1 }));
  });
  it("never covers a command that hits a floor or cannot be read", () => {
    for (const command of ["rm -rf ./dist", "cat ~/.ssh/id_rsa", "git push --force origin main", "npm test && rm -rf src", "bash -c \"$X\"", ""]) expect(bash(command), command).toBeUndefined();
  });
  it("covers edits of ordinary files inside the worktree only", () => {
    expect(edit(join(wt, "src/a.ts"))).toBe("edits");
    expect(edit(join(wt, "new/deep/b.ts"), "Write")).toBe("edits");
    expect(edit("src/a.ts")).toBe("edits");
    for (const path of [join(root, "other/a.ts"), "../other/a.ts", "/etc/passwd", join(wt, ".git/hooks/pre-commit"), join(wt, ".env"), join(wt, ".claude/settings.json"), join(wt, "src/.npmrc")]) {
      expect(edit(path), path).toBeUndefined();
    }
  });
  it("follows links: a plain name that lands elsewhere, or in .git, asks", () => {
    symlinkSync(join(root, "other"), join(wt, "out"));
    symlinkSync(join(wt, ".git", "hooks"), join(wt, "notes"));
    expect(edit(join(wt, "out/a.ts"))).toBeUndefined();
    expect(edit(join(wt, "notes/pre-commit"))).toBeUndefined();
  });
  it("never covers a question, the web, MCP, an unknown tool, or a run with no folder of its own", () => {
    for (const tool of ["AskUserQuestion", "WebFetch", "mcp__mail__send", "ExitPlanMode", "Mystery"]) {
      expect(approvalGrantKey({ tool, input: { url: "https://example.com", file_path: join(wt, "src/a.ts") } }, wt), tool).toBeUndefined();
      expect(approvalGrantKey({ tool, input: { command: "npm test" } }, wt), tool).toBeUndefined();
    }
    expect(approvalGrantKey({ tool: "Bash", input: { command: "npm test" } }, undefined)).toBeUndefined();
    for (const payload of [undefined, null, {}, { tool: "Bash" }, { tool: "Bash", input: ["npm test"] }]) expect(approvalGrantKey(payload, wt)).toBeUndefined();
  });
});
