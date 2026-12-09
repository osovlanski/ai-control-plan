/// <reference types="vite/client" />

const configuredOrigin = import.meta.env.VITE_API_BASE_URL?.trim();
export const publicReadOnlyMode = import.meta.env.VITE_WEB_MODE === "public-read-only";
const parsedOrigin = configuredOrigin && URL.canParse(configuredOrigin) ? new URL(configuredOrigin) : undefined;
export const publicGatewayConfigured = parsedOrigin?.protocol === "https:" && parsedOrigin.origin === configuredOrigin;
const apiOrigin = parsedOrigin?.origin ?? "";

/** Keep API and auth traffic on the configured API host in split-origin deployments. */
export function apiUrl(path: string): string {
  if (publicReadOnlyMode && !publicGatewayConfigured) throw new Error("Public Web requires an exact HTTPS Gateway origin");
  if (configuredOrigin && !parsedOrigin) throw new Error("Invalid API origin");
  if (!path.startsWith("/") || path.startsWith("//")) throw new Error("API path must be origin-relative");
  return `${apiOrigin}${path}`;
}
