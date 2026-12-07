/** Native integration checks for the pinned Codex CLI. Run via `pnpm test:native:codex`. */
import { accessSync, constants, existsSync, mkdtempSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { AgentSpec, AssistantId, BundleResponse, ProvisionedProfile, ProvisioningInput } from "@agent-plane/core";
import { jcs } from "@agent-plane/core";
import { CodexAdapter, probeCodexProfile } from "../../src/index.js";
import { sha256 } from "../../src/provisioning.js";

const INSTRUCTIONS = "# Composed for Codex\n\nUse \"pnpm\", never npm.\n";

function input(content: string): ProvisioningInput {
  const files = [{ relPath: "AGENTS.md", content, digest: sha256(content) }];
  const bundle: BundleResponse = {
    schemaVersion: "1.0", files,
    manifest: {
      harness: "codex", bundleDigest: sha256(jcs(files, "integer")), compiler: { name: "cockpit", version: "1" }, included: [], excluded: [],
      tokens: { estimated: 10, tokenMethod: "estimated", charsPerToken: 4, budget: 1000 },
    },
  };
  const spec: AgentSpec = {
    schema_version: "1.1", composition_revision_id: "CR-AG-1-1", task_id: "AG-1",
    intent: { kind: "coding", domains: [], complexity: "S", risk: "normal" },
    harness: "codex", model: { primary: { id: "fake-1" }, fallbacks: [] },
    registry: { snapshot_digest: `sha256:${"0".repeat(64)}`, observed_at: "2026-10-19T00:00:00.000Z", stale: false },
    assets: { skills: [], mcp_servers: [], subagents: [] },
    context: { fragments: [], memory_bundles: [], bundle_digest: bundle.manifest.bundleDigest, compiler: { name: "cockpit", version: "1", tokens: 10, token_method: "estimated", chars_per_token: 4 } },
    policy: { revision: { id: "p", digest: `sha256:${"1".repeat(64)}` }, permission: "auto", tool_allowlist: [], budget: {} },
    workspace: { repository_id: "r", branch: "task/AG-1", worktree_id: "w" },
    provisioning: { requested: "isolated" }, explanation_ref: "CD-AG-1-1",
  };
  return { spec, bundle, root: join(mkdtempSync(join(tmpdir(), "native-codex-probe-")), "run_1"), sessionId: "run_1" };
}

async function provisioned(adapter: CodexAdapter, value: ProvisioningInput): Promise<ProvisionedProfile> {
  return adapter.provision(await adapter.prepare(value));
}

const byName = (checks: { name: string; ok: boolean }[]) => Object.fromEntries(checks.map((c) => [c.name, c.ok]));

/** The SDK's pinned CLI, resolved the way `codexSdkBinary` does. */
function pinnedCodex(): string | undefined {
  const triple = ({ "linux-x64": "x86_64-unknown-linux-musl", "linux-arm64": "aarch64-unknown-linux-musl", "darwin-arm64": "aarch64-apple-darwin", "darwin-x64": "x86_64-apple-darwin" } as Record<string, string>)[`${process.platform}-${process.arch}`];
  if (!triple) return undefined;
  try {
    const sdk = createRequire(join(realpathSync(fileURLToPath(new URL("../../node_modules/@openai/codex-sdk", import.meta.url))), "dist/index.js"));
    const cli = createRequire(sdk.resolve("@openai/codex/package.json"));
    const bin = join(dirname(cli.resolve(`@openai/codex-${process.platform}-${process.arch}/package.json`)), `vendor/${triple}/bin/codex`);
    if (!existsSync(bin)) return undefined;
    accessSync(bin, constants.X_OK);
    return bin;
  } catch {
    return undefined;
  }
}

const realCodex = pinnedCodex();
if (!realCodex) throw new Error("Native Codex integration was selected but the pinned Codex executable is unavailable.");

describe("probeCodexProfile against the pinned Codex binary", () => {
  it("passes for the profile's instructions and fails when the launch drifts from the bundle", async () => {
    const adapter = new CodexAdapter("codex" as AssistantId, { probePromptInput: true, codex: { codexPathOverride: realCodex } });
    const profile = await provisioned(adapter, input(INSTRUCTIONS));
    const verification = await adapter.verify(profile);
    expect(verification.checks.filter((c) => !c.ok)).toEqual([]);
    expect(byName(verification.checks)).toMatchObject({ prompt_input_exit: true, prompt_input_output: true, prompt_input_instructions: true, prompt_input_bundle_text: true });

    const drifted: ProvisionedProfile = { ...profile, plan: { ...profile.plan, launch: { harness: "codex", config: { developer_instructions: "# Not the bundle\n" } } } };
    const checks = await probeCodexProfile(drifted, { codexPath: realCodex });
    expect(byName(checks)).toMatchObject({ prompt_input_exit: true, prompt_input_instructions: true, prompt_input_bundle_text: false });
  }, 30_000);
});
