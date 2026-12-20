import { NotSupportedError, type RunSpec } from "@agent-plane/core";
import { codexConfigArgs, codexProfileConfig } from "./codex-probe.js";
import type { CodexAppServerProtocol, RpcFrame } from "./codex-app-server-protocol.js";
import { codexPermissions } from "./codex-permissions.js";

export const PROFILE_EXECUTABLE = "/usr/local/lib/aos/codex-profile";

export function profileSettingsFor(run: RunSpec) {
  const p = run.profile;
  if (p?.harness !== "codex" || p.fidelity !== "full" || p.launch.harness !== "codex") {
    throw new NotSupportedError("profiled Codex requires a verified full Codex profile");
  }
  if (p.secretRefs.length || Object.keys(run.secretEnv ?? {}).length) throw new NotSupportedError("secrets on profiled Codex");
  const { sandboxMode, approvalPolicy } = run.permissionPolicy.mode === "prompt-on-escalation"
    ? { sandboxMode: "workspace-write", approvalPolicy: "on-request" }
    : codexPermissions(run.permissionPolicy);
  const config = codexProfileConfig(undefined, p.launch, p.root);
  const lines = codexConfigArgs({ ...config, cli_auth_credentials_store: "file", forced_login_method: "chatgpt",
    // ChatGPT login otherwise adds codex_apps outside the pinned MCP inventory.
    features: { apps: false },
    approval_policy: approvalPolicy, approvals_reviewer: "user", sandbox_mode: sandboxMode,
    sandbox_workspace_write: { network_access: false } })
    .filter((_, i) => i % 2 === 1);
  return {
    prelude: Buffer.from(lines.join("\n") + "\n").toString("base64") + "\n",
    params: { sandbox: sandboxMode, approvalPolicy, approvalsReviewer: "user", ephemeral: true },
    instructions: p.launch.config.developer_instructions,
    servers: Object.keys(p.launch.mcpServers ?? {}),
    profileDigest: p.profileDigest,
  };
}

const obj = (v: unknown) => v && typeof v === "object" ? v as Record<string, unknown> : {};

// No turn is submitted until the serving thread confirms the requested boundaries.
export async function profileEvidence(rpc: CodexAppServerProtocol, settings: ReturnType<typeof profileSettingsFor>,
  response: RpcFrame, threadId: string, cwd: string) {
  const result = response.result;
  const sandbox = obj(result?.sandbox);
  const write = settings.params.sandbox === "workspace-write";
  if (result?.approvalPolicy !== settings.params.approvalPolicy || result?.approvalsReviewer !== "user" ||
      sandbox.type !== (write ? "workspaceWrite" : "readOnly") || sandbox.networkAccess !== false ||
      (write && (!Array.isArray(sandbox.writableRoots) || sandbox.writableRoots.some(root => root !== cwd)))) {
    throw Error("Unconfirmed Codex permissions");
  }
  const config = await rpc.request("config/read", { cwd, includeLayers: false });
  if (config.error || !config.result?.config ||
      (obj(config.result.config).developer_instructions ?? undefined) !== settings.instructions) throw Error("Codex instruction mismatch");
  const inventory = await rpc.request("mcpServerStatus/list", { threadId, detail: "full" });
  const rows = inventory.result?.data;
  const names = new Set(settings.servers);
  if (inventory.error || inventory.result?.nextCursor || !Array.isArray(rows) || rows.length !== names.size ||
      rows.some(row => !names.delete(row.name) || row.toolsError || !Object.keys(obj(row.tools)).length ||
        (row.name === "installed_diy_server" && !Object.hasOwn(obj(row.tools),"diy.plan_project")))) {
    throw Error("Codex MCP inventory mismatch");
  }
  return { profileDigest: settings.profileDigest, ok: true,
    checks: ["sandbox", "approval_policy", "developer_instructions", "mcp_inventory"].map(name => ({ name, ok: true, detail: "matched" })) };
}
