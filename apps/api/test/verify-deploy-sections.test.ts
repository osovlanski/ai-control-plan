// Deploy pipeline phase 0: scripts/verify-deploy.sh SECTIONS and STAMP settings
// (docs/autopilot/deploy-pipeline-design.md section 7, phase 0). Driven as a process against a
// throwaway checkout and, for section 4, a stub listener on loopback. No systemd, no Tailscale.
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const script = path.join(repoRoot, "scripts/verify-deploy.sh");
const root = mkdtempSync(path.join(tmpdir(), "verify-deploy-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid",
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
};

let n = 0;
/** A clean checkout whose ignored apps/web/dist carries a build stamp for `stamp` (default: HEAD). */
function checkout(opts: { stamp?: string | null; dirty?: boolean; marker?: string } = {}) {
  const dir = path.join(root, `op${n++}`);
  mkdirSync(path.join(dir, "packages/core/src"), { recursive: true });
  writeFileSync(path.join(dir, "packages/core/src/contracts.ts"), 'export const CONTROL_PLANE_API_VERSION = "2.40";\n');
  writeFileSync(path.join(dir, ".gitignore"), "dist/\n");
  const g = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "commit.gpgsign=false", ...args], { env: GIT_ENV, encoding: "utf8" }).trim();
  g("init", "-q");
  g("add", "-A");
  // Committed in the past so the build written below is newer than the commit.
  execFileSync("git", ["-C", dir, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "c"], { env: { ...GIT_ENV, GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z", GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z" } });
  const head = g("rev-parse", "HEAD");
  const dist = path.join(dir, "apps/web/dist");
  mkdirSync(path.join(dist, "assets"), { recursive: true });
  const commit = opts.stamp === undefined ? head : opts.stamp;
  const meta = commit === null ? "" : `<meta name="agent-plane-build" content="${commit}">`;
  writeFileSync(path.join(dist, "index.html"), `<!doctype html><html><head>${meta}<script type="module" src="/assets/index-abc123.js"></script></head></html>\n`);
  writeFileSync(path.join(dist, "assets/index-abc123.js"), `console.log(${JSON.stringify(opts.marker ?? "Mission details")});\n`);
  if (commit !== null) {
    writeFileSync(path.join(dist, "build.json"), JSON.stringify({ schema: "agent-plane-build/v1", commit, dirty: opts.dirty ?? false, builtAt: "2026-12-16T00:00:00.000Z" }, null, 2));
  }
  return { dir, head, dist };
}

function verify(env: Record<string, string>, args: string[] = []): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn("bash", [script, ...args], { env: { PATH: process.env.PATH ?? "", HOME: root, WAIT: "0", MARKERS: "", ...env } });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("close", (code) => resolve({ code, out }));
  });
}

describe("verify-deploy SECTIONS", () => {
  it("runs only the named sections, and needs no systemctl when section 3 is off", async () => {
    const op = checkout();
    const r = await verify({ OP: op.dir, SECTIONS: "1 2", STAMP: "require", PATH: noSystemctlPath() });
    expect(r.out).toContain("== 1. checkout\n");
    expect(r.out).toContain("== 2. web build on disk\n");
    for (const s of ["3. service", "4. what the listener actually serves", "5. phone path"]) {
      expect(r.out).toContain(`== ${s} (skipped by SECTIONS)`);
    }
    expect(r.out).not.toContain("missing tool");
    expect(r.out).toContain("VERDICT: PASS - sections 1 2 only");
    expect(r.code).toBe(0);
  });

  it("accepts commas", async () => {
    const op = checkout();
    const r = await verify({ OP: op.dir, SECTIONS: "1,2" });
    expect(r.code).toBe(0);
    expect(r.out).toContain("== 4. what the listener actually serves (skipped by SECTIONS)");
  });

  it.each([["6"], ["x"], ["1 x"], [" , "]])("SECTIONS=%j is BLOCKED (exit 2) before any check", async (sections) => {
    const op = checkout();
    const r = await verify({ OP: op.dir, SECTIONS: sections });
    expect(r.code).toBe(2);
    expect(r.out).toMatch(/^BLOCKED {2}SECTIONS/);
    expect(r.out).not.toContain("== 1.");
  });

  it("default (all) still requires systemctl, so the box behaviour is unchanged", async () => {
    const op = checkout();
    const r = await verify({ OP: op.dir, PATH: noSystemctlPath() });
    expect(r.code).toBe(2);
    expect(r.out).toContain("BLOCKED  missing tool: systemctl");
  });

  it("a FAIL in a selected section still fails the run", async () => {
    const op = checkout();
    const r = await verify({ OP: op.dir, SECTIONS: "1" }, ["0000000"]);
    expect(r.out).toContain("FAIL  HEAD");
    expect(r.code).toBe(1);
  });
});

describe("verify-deploy STAMP (build stamp)", () => {
  it("a stamp from another commit fails", async () => {
    const op = checkout({ stamp: "f".repeat(40) });
    const r = await verify({ OP: op.dir, SECTIONS: "2" }, [op.head]);
    expect(r.out).toContain("FAIL  build stamp fffffff, expected");
    expect(r.code).toBe(1);
  });

  it("a build from a dirty tree fails", async () => {
    const op = checkout({ dirty: true });
    const r = await verify({ OP: op.dir, SECTIONS: "2" }, [op.head]);
    expect(r.out).toContain(`PASS  build stamp ${op.head.slice(0, 7)} matches`);
    expect(r.out).toContain("FAIL  build stamp says the tree was dirty");
    expect(r.code).toBe(1);
  });

  it("no stamp: WARN under auto (old builds still pass), FAIL under require, silent under off", async () => {
    const op = checkout({ stamp: null });
    const auto = await verify({ OP: op.dir, SECTIONS: "2" }, [op.head]);
    expect(auto.out).toContain("WARN  dist/build.json missing");
    expect(auto.code).toBe(0);
    const req = await verify({ OP: op.dir, SECTIONS: "2", STAMP: "require" }, [op.head]);
    expect(req.out).toContain("FAIL  dist/build.json missing (STAMP=require)");
    expect(req.code).toBe(1);
    const off = await verify({ OP: op.dir, SECTIONS: "2", STAMP: "off" }, [op.head]);
    expect(off.out).not.toContain("build.json");
    expect(off.code).toBe(0);
  });

  it("STAMP must be auto, require or off", async () => {
    const op = checkout();
    const r = await verify({ OP: op.dir, STAMP: "yes" });
    expect(r.code).toBe(2);
    expect(r.out).toContain("BLOCKED  STAMP must be");
  });

  it("MARKERS still checks the bundle when set, and an empty MARKERS skips it", async () => {
    const op = checkout({ marker: "Mission details" });
    const hit = await verify({ OP: op.dir, SECTIONS: "2", MARKERS: "Mission details" });
    expect(hit.out).toContain('PASS  bundle contains "Mission details"');
    const miss = await verify({ OP: op.dir, SECTIONS: "2", MARKERS: "Private link" });
    expect(miss.out).toContain('FAIL  bundle lacks "Private link"');
    expect(miss.code).toBe(1);
    const none = await verify({ OP: op.dir, SECTIONS: "2", MARKERS: "" });
    expect(none.out).not.toContain("bundle contains");
    expect(none.code).toBe(0);
  });
});

describe("verify-deploy section 4 against a stub listener", () => {
  let server: Server;
  let port = 0;
  let served = "";
  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.url === "/") { res.writeHead(200, { "content-type": "text/html" }); res.end(served); return; }
      if (req.url === "/assets/index-abc123.js") { res.writeHead(200); res.end("x"); return; }
      if (req.url === "/api/health") { res.writeHead(401); res.end(); return; }
      res.writeHead(404); res.end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it("passes when the served page carries the stamp of dist/build.json", async () => {
    const op = checkout();
    served = readFileSync(path.join(op.dist, "index.html"), "utf8");
    const r = await verify({ OP: op.dir, SECTIONS: "1 2 4", STAMP: "require", PORT: String(port) });
    expect(r.out).toContain(`PASS  served page carries build stamp ${op.head.slice(0, 7)}`);
    expect(r.out).toContain("PASS  anonymous /api/health is 401");
    expect(r.out).toContain("result: 10 pass, 0 fail, 0 warn");
    expect(r.code).toBe(0);
  });

  it("fails when the listener serves a page from another build", async () => {
    const op = checkout();
    served = readFileSync(path.join(op.dist, "index.html"), "utf8").replace(op.head, "e".repeat(40));
    const r = await verify({ OP: op.dir, SECTIONS: "4", PORT: String(port) });
    expect(r.out).toContain("FAIL  served page stamp 'eeeeeee' differs from dist/build.json");
    expect(r.code).toBe(1);
  });
});

/** PATH with systemctl hidden: a directory of symlinks to everything else the script needs. */
function noSystemctlPath(): string {
  const bin = path.join(root, "bin-no-systemctl");
  try {
    mkdirSync(bin);
    for (const tool of ["git", "curl", "grep", "date", "sed", "head", "ls", "mktemp", "rm", "tr", "sleep", "bash"]) {
      const real = execFileSync("bash", ["-c", `command -v ${tool}`], { encoding: "utf8" }).trim();
      execFileSync("ln", ["-s", real, path.join(bin, tool)]);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
  return bin;
}
