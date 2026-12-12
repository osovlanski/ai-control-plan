import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assembleBundle, type BundleRequest } from "../../api/src/bundle-contract.js";
import { computeSnapshotDigest, REGISTRY_VERSION_HEADER } from "../../api/src/registry-contract.js";
import { bootPlane, type Plane } from "./helpers.js";

const TOKEN = "FAKE-registry-not-real";

export interface ComposedPlane {
  plane: Plane;
  repo: string;
  close(): Promise<void>;
}

/** A real composer and agent lane with a disposable repository and local fake registry. */
export async function bootComposedPlane(assistants = ["fake"]): Promise<ComposedPlane> {
  const root = mkdtempSync(join(tmpdir(), "aos-run-"));
  const repo = join(root, "repo with spaces");
  mkdirSync(repo);
  const profilesRoot = join(root, "profiles");
  mkdirSync(profilesRoot);
  chmodSync(profilesRoot, 0o2750);
  writeFileSync(join(repo, "README.md"), "Disposable CLI fixture\n");
  function git(...args: string[]) {
    execFileSync("git", ["-C", repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args]);
  }
  git("init", "-q");
  git("add", "README.md");
  git("commit", "-qm", "Initialize fixture");
  const tokenPath = join(root, "registry-token");
  writeFileSync(tokenPath, TOKEN, { mode: 0o600 });
  const registry = createServer(async (req, res) => {
    const send = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(body));
    };
    if (req.headers.authorization !== `Bearer ${TOKEN}`) {
      send(401, { error: { code: "unauthenticated" } });
    } else if (req.method === "GET" && req.url === "/api/v1/registry/assets") {
      send(200, { schemaVersion: "1.0", snapshotDigest: computeSnapshotDigest([]), assets: [] }, { [REGISTRY_VERSION_HEADER]: "1.0" });
    } else if (req.method === "POST" && req.url === "/api/v1/registry/bundle") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const request = JSON.parse(Buffer.concat(chunks).toString()) as BundleRequest;
      send(200, assembleBundle({
        request, rendered: [{ relPath: "CLAUDE.md", content: "# Disposable fixture" }],
        compiler: { name: "fixture", version: "1.0.0" }, included: [], excluded: [],
      }));
    } else {
      send(404, { error: { code: "not_found" } });
    }
  });
  async function close() {
    registry.closeAllConnections();
    await new Promise<void>(resolve => registry.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
  try {
    registry.listen(0, "127.0.0.1");
    await once(registry, "listening");
    const port = (registry.address() as AddressInfo).port;
    const plane = await bootPlane(`
assistants:
${assistants.map(id => `  ${id}:
    provider: fake
    options:
      agentUser: true
      models: [{ id: opus }, { id: sonnet }, { id: haiku }]`).join("\n")}
repoAllowlist: [${JSON.stringify(repo)}]
mcp:
  repos: { fixture: ${JSON.stringify(repo)} }
execution:
  harnessModes: { single: true }
  agentUser:
    profilesRoot: ${JSON.stringify(profilesRoot)}
    worktreesRoot: ${JSON.stringify(join(root, "worktrees"))}
    closeSchedule: ${JSON.stringify(join(root, "windows"))}
policy:
  approvalMode: prompt-on-escalation
registry:
  cockpit:
    enabled: true
    baseUrl: http://127.0.0.1:${port}
    tokenPath: ${JSON.stringify(tokenPath)}
composer:
  enabled: true
  requireRevision: true
`);
    return {
      repo, plane,
      async close() {
        try { await plane.close(); } finally { await close(); }
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
