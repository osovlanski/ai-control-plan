import { startPublicGateway } from "./public-gateway.js";

try {
  const gateway = await startPublicGateway({
    socketPath: process.env.ACP_PUBLIC_GATEWAY_SOCKET ?? "",
    ingressGroupId: Number(process.env.ACP_PUBLIC_GATEWAY_INGRESS_GID || "NaN"),
    planeSocketPath: process.env.ACP_PUBLIC_PLANE_SOCKET ?? "",
    apiOrigin: process.env.ACP_PUBLIC_API_ORIGIN ?? "",
    webOrigin: process.env.ACP_PUBLIC_WEB_ORIGIN ?? "",
    oidcAuthorizationEndpoint: process.env.ACP_PUBLIC_OIDC_AUTHORIZE_URL ?? "",
    oidcClientId: process.env.ACP_PUBLIC_OIDC_CLIENT_ID ?? "",
  });
  console.info("Public Gateway listening on its ingress socket");
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => { void gateway.close(); });
} catch {
  // Never serialize parser errors, configuration values, request targets or headers.
  console.error("Public Gateway startup failed");
  process.exitCode = 1;
}
