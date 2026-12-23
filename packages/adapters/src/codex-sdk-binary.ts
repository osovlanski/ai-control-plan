import { findCodexPath } from "@openai/codex-sdk";

/** The pnpm patch exports the pinned SDK constructor's own resolver, including its legacy fallback. */
export function codexSdkBinary(): string {
  return codexSdkPath().executablePath;
}

/** The same resolution with the directories the SDK puts on PATH beside the binary (its bundled `rg`). */
export function codexSdkPath(): { executablePath: string; pathDirs: string[] } {
  const { executablePath, pathDirs } = findCodexPath();
  return { executablePath, pathDirs };
}
