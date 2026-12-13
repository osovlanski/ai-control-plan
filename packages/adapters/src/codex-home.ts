import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";

// Owner-provisioned. Check on each launch, including resumes, without reading credentials.
export function isolatedCodexContext(home: string) {
  const shared = join(homedir(), ".codex");
  if (!isAbsolute(home) || resolve(home) !== home || home === homedir() || home === sep ||
      home === shared || home.startsWith(shared + sep) || realpathSync(home) !== home) {
    throw new Error("Expected a separate canonical Codex home");
  }
  const dir = lstatSync(home);
  if (!dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o777) !== 0o700) {
    throw new Error("Isolated Codex home must be owner-only (0700)");
  }
  const auth = lstatSync(join(home, "auth.json"), { throwIfNoEntry: false });
  if (auth && (!auth.isFile() || auth.nlink !== 1 || auth.uid !== dir.uid || (auth.mode & 0o077) !== 0)) {
    throw new Error("Unsafe isolated Codex login file");
  }
  const env: Record<string, string> = { CODEX_HOME: home, HOME: home };
  for (const key of ["PATH", "LANG", "LC_ALL", "TZ"]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return { env, hasLoginFile: !!auth };
}
