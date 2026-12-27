import { join } from "node:path";
import type { AgentSpec, BundleResponse, ProvisioningInput } from "@agent-plane/core";
import { jcs } from "@agent-plane/core";
import { sha256 } from "../../src/provisioning.js";

export function input(root: string, content: string, permission: AgentSpec["policy"]["permission"] = "auto"): ProvisioningInput {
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
    policy: { revision: { id: "p", digest: `sha256:${"1".repeat(64)}` }, permission, tool_allowlist: [], budget: {} },
    workspace: { repository_id: "r", branch: "task/AG-1", worktree_id: "w" },
    provisioning: { requested: "isolated" }, explanation_ref: "CD-AG-1-1",
  };
  return { spec, bundle, root: join(root, "run_1"), sessionId: "run_1" };
}
