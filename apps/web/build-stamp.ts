// Build stamp (docs/autopilot/deploy-pipeline-design.md section 6.6 step 3): every production
// build records the commit it was built from, so scripts/verify-deploy.sh can tell which commit a
// dist and a running listener carry without release-specific UI strings.
//
// - dist/build.json: { schema, commit, dirty, builtAt }
// - index.html: <meta name="agent-plane-build" content="<commit>">, which is what the listener serves
//
// The commit is `git rev-parse HEAD` of this checkout. AGENT_PLANE_BUILD_SHA overrides it (a full
// 40-hex SHA) for a build outside a git checkout. With neither, the commit is "unknown" and
// verify-deploy.sh fails the stamp check rather than guessing.
import { execFileSync } from "node:child_process";
import type { Plugin } from "vite";

export const BUILD_STAMP_SCHEMA = "agent-plane-build/v1";
export const BUILD_META_NAME = "agent-plane-build";

export interface BuildStamp {
  schema: typeof BUILD_STAMP_SCHEMA;
  commit: string;
  dirty: boolean | null;
  builtAt: string;
}

function git(args: string[], cwd: string): string | null {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

export function readBuildStamp(cwd: string, env: NodeJS.ProcessEnv = process.env, now: Date = new Date()): BuildStamp {
  const override = env.AGENT_PLANE_BUILD_SHA?.trim();
  if (override !== undefined && override !== "" && !/^[0-9a-f]{40}$/.test(override)) {
    throw new Error("AGENT_PLANE_BUILD_SHA must be a full 40-character lowercase hex commit SHA");
  }
  const head = git(["rev-parse", "HEAD"], cwd);
  const commit = override || head || "unknown";
  const status = git(["status", "--porcelain"], cwd);
  // `dirty` describes this checkout, so it is only meaningful when the commit is its HEAD.
  const dirty = status === null || (override && override !== head) ? null : status !== "";
  return { schema: BUILD_STAMP_SCHEMA, commit, dirty, builtAt: now.toISOString() };
}

export function buildStamp(): Plugin {
  let stamp: BuildStamp | undefined;
  return {
    name: "agent-plane-build-stamp",
    apply: "build",
    configResolved(config) {
      stamp = readBuildStamp(config.root);
    },
    transformIndexHtml() {
      if (!stamp) return [];
      return [{ tag: "meta", attrs: { name: BUILD_META_NAME, content: stamp.commit }, injectTo: "head" }];
    },
    generateBundle() {
      if (!stamp) return;
      this.emitFile({ type: "asset", fileName: "build.json", source: `${JSON.stringify(stamp, null, 2)}\n` });
    },
  };
}
