import { startPublicGateway } from "./public-gateway.js";

const numericId = (value = "") => /^\d+$/.test(value) ? Number(value) : NaN;
const shutdownRequested = new AbortController();
let running: Awaited<ReturnType<typeof startPublicGateway>> | undefined;
const shutdown = () => {
  shutdownRequested.abort();
  void running?.close().catch(() => {
    console.error("Public Gateway shutdown failed");
    process.exitCode = 1;
  });
};
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, shutdown);

try {
  running = await startPublicGateway({
    socketPath: process.env.ACP_PUBLIC_GATEWAY_SOCKET ?? "",
    ingressGroupId: numericId(process.env.ACP_PUBLIC_GATEWAY_INGRESS_GID),
    planeSocketPath: process.env.ACP_PUBLIC_PLANE_SOCKET ?? "",
    planeUserId: numericId(process.env.ACP_PUBLIC_PLANE_UID),
    planeGroupId: numericId(process.env.ACP_PUBLIC_PLANE_GID),
    apiOrigin: process.env.ACP_PUBLIC_API_ORIGIN ?? "",
    webOrigin: process.env.ACP_PUBLIC_WEB_ORIGIN ?? "",
    oidcAuthorizationEndpoint: process.env.ACP_PUBLIC_OIDC_AUTHORIZE_URL ?? "",
    oidcClientId: process.env.ACP_PUBLIC_OIDC_CLIENT_ID ?? "",
  }, shutdownRequested.signal);
  if (shutdownRequested.signal.aborted) shutdown();
  else console.info("Public Gateway listening on its ingress socket");
} catch {
  // Never serialize parser errors, configuration values, request targets or headers.
  if (!shutdownRequested.signal.aborted) {
    console.error("Public Gateway startup failed");
    process.exitCode = 1;
  }
}
