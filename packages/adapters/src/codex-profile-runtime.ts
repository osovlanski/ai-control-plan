import { NotSupportedError, type RunSpec } from "@agent-plane/core";
import { codexConfigArgs, codexProfileConfig } from "./codex-probe.js";
import type { CodexAppServerProtocol, RpcFrame } from "./codex-app-server-protocol.js";
import { codexInstalledServer } from "./installed-agents.js";
import { codexPermissions } from "./codex-permissions.js";

export const PROFILE_EXECUTABLE = "/usr/local/lib/aos/codex-profile";

/**
 * The commands' PATH: the launcher's own, with the root-owned node, npm and pnpm of `setup/aos-setup` first, as
 * `setup/run-as-agent` has it. Without it a host whose npm is in a home folder has none here. It is only where to
 * look: the folder is read-only in the sandbox and there is still no network, so an install still asks.
 */
export const TOOLS_PATH = "/opt/aos-tools/bin:/usr/local/bin:/usr/bin:/bin";

/**
 * Codex's sandbox mounts a worktree's Git files read-only and its private home has no Git author, so each
 * commit it tries is an approval, and the first one fails. The plane commits what a run leaves behind anyway.
 * It is a developer instruction, after the bundle's own: as a second text of the request, Codex still tried.
 */
export const LEAVE_UNCOMMITTED = "Note from the control plane that runs you: leave your changes uncommitted in this folder. " +
  "The control plane commits them when you finish. Do not run git add or git commit unless the user's request asks for a commit.";

export function profileSettingsFor(run: RunSpec) {
  const p = run.profile;
  if (p?.harness !== "codex" || p.fidelity !== "full" || p.launch.harness !== "codex") {
    throw new NotSupportedError("profiled Codex requires a verified full Codex profile");
  }
  if (p.secretRefs.length || Object.keys(run.secretEnv ?? {}).length) throw new NotSupportedError("secrets on profiled Codex");
  const { sandboxMode, approvalPolicy } = run.permissionPolicy.mode === "prompt-on-escalation"
    ? { sandboxMode: "workspace-write", approvalPolicy: "on-request" }
    : codexPermissions(run.permissionPolicy);
  const bundle = p.launch.config.developer_instructions;
  const instructions = sandboxMode === "workspace-write" ? [bundle, LEAVE_UNCOMMITTED].filter(Boolean).join("\n\n") : bundle;
  const config = codexProfileConfig(undefined, p.launch, p.root);
  // Codex asks before every MCP call and this path relays no MCP question, so it refuses them all.
  // Only host-reviewed tools are allowed ahead: the read tools, and outside a read-only run the few
  // that save with nobody there. Quoted, because the tool name holds a dot.
  const allowedAhead = Object.entries(p.launch.mcpServers ?? {}).flatMap(([name, server]) => {
    const release = codexInstalledServer(server);
    return [...release?.readTools ?? [], ...(run.permissionPolicy.mode === "read-only" ? [] : release?.unattendedWriteTools ?? [])].map(tool =>
      `mcp_servers.${name}.tools.${JSON.stringify(tool)}.approval_mode="approve"`);
  });
  const lines = codexConfigArgs({ ...config, ...(instructions ? { developer_instructions: instructions } : {}), cli_auth_credentials_store: "file", forced_login_method: "chatgpt",
    // ChatGPT login otherwise adds codex_apps outside the pinned MCP inventory.
    features: { apps: false },
    approval_policy: approvalPolicy, approvals_reviewer: "user", sandbox_mode: sandboxMode,
    shell_environment_policy: { set: { PATH: TOOLS_PATH } },
    sandbox_workspace_write: { network_access: false } })
    .filter((_, i) => i % 2 === 1).concat(allowedAhead);
  return {
    prelude: Buffer.from(lines.join("\n") + "\n").toString("base64") + "\n",
    params: { sandbox: sandboxMode, approvalPolicy, approvalsReviewer: "user", ephemeral: true },
    instructions,
    servers: new Map(Object.entries(p.launch.mcpServers ?? {}).map(([name, server]) =>
      [name, codexInstalledServer(server)?.tools] as const)),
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
  const names = new Set(settings.servers.keys());
  if (inventory.error || inventory.result?.nextCursor || !Array.isArray(rows) || rows.length !== names.size ||
      rows.some(row => {
        const actual = Object.keys(obj(row.tools));
        const expected = settings.servers.get(row.name);
        return !names.delete(row.name) || row.toolsError || !actual.length ||
          (expected && (actual.length !== expected.length || actual.some(tool => !expected.includes(tool))));
      })) {
    throw Error("Codex MCP inventory mismatch");
  }
  return { profileDigest: settings.profileDigest, ok: true,
    checks: ["sandbox", "approval_policy", "developer_instructions", "mcp_inventory"].map(name => ({ name, ok: true, detail: "matched" })) };
}
