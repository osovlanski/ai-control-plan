/// <reference types="vite/client" />

const configuredOrigin = import.meta.env.VITE_API_BASE_URL?.trim();
const apiOrigin = configuredOrigin ? new URL(configuredOrigin).origin : "";

/** Keep API and auth traffic on the configured API host in split-origin deployments. */
export function apiUrl(path: string): string {
  if (!path.startsWith("/") || path.startsWith("//")) throw new Error("API path must be origin-relative");
  return `${apiOrigin}${path}`;
}
