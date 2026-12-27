import { ProvisioningError, reviewedAgentForAsset, type ProfileMcpServer } from "@agent-plane/core";

/** Use the registry id and launch pin, never the sanitized MCP name or manifest claims. */
export function reviewedServer(server: ProfileMcpServer) {
  const release = reviewedAgentForAsset(server.asset.id);
  if (release && server.asset.id === "installed." + release.id + ".server" &&
      server.args.at(-1) === release.packageDigest && !Object.keys(server.envRefs).length &&
      release.tools.length) return release;
}

/** Ordinary servers retain their own configuration. Installed servers must have a host review. */
export function codexInstalledServer(server: ProfileMcpServer) {
  if (!server.asset.id.startsWith("installed.")) return undefined;
  const release = reviewedServer(server);
  if (!release) throw new ProvisioningError("unsupported_asset", "Codex requires a reviewed local package");
  return release;
}
