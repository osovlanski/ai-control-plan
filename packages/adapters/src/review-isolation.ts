/**
 * API 2.48: what `RunSpec.isolation: "review"` means at launch. A reviewer reads work it must not
 * trust, so it gets no way to act on what that work says: no MCP servers, apps, plugins, hooks or web,
 * and no write access. Each adapter that declares `harness.reviewIsolation` builds its launch from here.
 */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import type { CodexOptions } from "@openai/codex-sdk";
import { NotSupportedError, type RunSpec } from "@agent-plane/core";

/** Refuses, before any process exists, a review that would launch with more than a review may have. */
export function requireReviewable(run: RunSpec): boolean {
  if (run.isolation === undefined) return false;
  if (run.isolation !== "review") throw new NotSupportedError(`isolation ${JSON.stringify(run.isolation)}`);
  if (run.permissionPolicy.mode !== "read-only") throw new NotSupportedError("a review that is not read-only");
  if (run.profile || run.runAs) throw new NotSupportedError("a review with a provisioned profile or as the agent user");
  return true;
}

/** Claude Code: no settings file is read, no server is configured, and only the three reading tools exist. */
export const CLAUDE_REVIEW_OPTIONS = {
  settingSources: [],
  strictMcpConfig: true,
  mcpServers: {},
  tools: ["Read", "Glob", "Grep"],
  settings: { disableClaudeAiConnectors: true, disableAllHooks: true },
} satisfies Partial<Options>;

/**
 * Codex: `--config` overrides, checked against codex 0.179.0 by reading the request it sends.
 * `read-only` alone leaves MCP servers and apps on. `skills.include_instructions` keeps the reviewed
 * repository's own skills out of the prompt, `project_doc_max_bytes` its AGENTS.md. The owner's
 * `$CODEX_HOME/AGENTS.md` has no switch and is still read: it is the owner's text and adds no tool.
 * `agents.enabled` is what keeps sub-agents out. The model's catalog entry picks the second version of
 * those tools, and neither `features.multi_agent` nor `features.multi_agent_v2` turns that off.
 */
export const CODEX_REVIEW_CONFIG: NonNullable<CodexOptions["config"]> = {
  features: {
    apps: false, plugins: false, remote_plugin: false, hooks: false, browser_use: false, browser_use_external: false, in_app_browser: false,
    computer_use: false, image_generation: false, multi_agent: false, goals: false, memories: false, tool_suggest: false, skill_mcp_dependency_install: false, skill_search: false,
  },
  agents: { enabled: false },
  skills: { include_instructions: false },
  web_search: "disabled",
  project_doc_max_bytes: 0,
};

const shellQuote = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`;

/**
 * The SDK builds `codex exec`'s argv itself and has no option for `--ignore-user-config`, the only
 * way to leave `~/.codex/config.toml` (and the MCP servers in it) out while keeping the login. This is
 * the executable the SDK is given instead: it adds the two flags and becomes the real binary.
 */
export function codexReviewLauncher(binary: { executablePath: string; pathDirs: readonly string[] }): { path: string; dispose(): void } {
  const dir = mkdtempSync(join(tmpdir(), "aos-codex-review-"));
  const path = join(dir, "codex");
  writeFileSync(path, [
    "#!/bin/sh",
    '[ "$1" = exec ] || { echo "review launcher: expected codex exec" >&2; exit 64; }',
    "shift",
    ...(binary.pathDirs.length ? [`PATH=${shellQuote(binary.pathDirs.join(":"))}:"$PATH"; export PATH`] : []),
    `exec ${shellQuote(binary.executablePath)} exec --ignore-user-config --ignore-rules "$@"`,
    "",
  ].join("\n"));
  chmodSync(path, 0o700);
  return { path, dispose: () => rmSync(dir, { recursive: true, force: true }) };
}
