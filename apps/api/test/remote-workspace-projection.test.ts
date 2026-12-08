import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { command, ownerSession, startRemoteRig, viaProxy, type RemoteRig } from "./helpers/remote-rig.js";

let rig: RemoteRig | undefined;
let repoRoot: string | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
  if (repoRoot) rmSync(repoRoot, { recursive: true, force: true });
  repoRoot = undefined;
});

describe("remote workspace projection", () => {
  it("returns repository aliases, not host paths, and resolves an alias for remote task creation", async () => {
    rig = await startRemoteRig();
    repoRoot = mkdtempSync(join(tmpdir(), "acp-remote-repo-not-real-"));
    rig.config.repoAllowlist.push(repoRoot);
    rig.config.mcp.repos.personal = repoRoot;
    const owner = await ownerSession(rig);

    const remote = await viaProxy(rig, "GET", "/api/workspace", { cookie: owner.cookie, "sec-fetch-site": "same-origin" });
    expect(remote.status).toBe(200);
    expect(JSON.parse(remote.body).repoAllowlist).toEqual(["personal"]);
    expect(remote.body).not.toContain(repoRoot);

    const created = await viaProxy(rig, "POST", "/api/tasks", command(rig, owner), JSON.stringify({ goal: "remote alias create", repoPath: "personal" }));
    expect(created.status).toBe(201);
    expect(JSON.parse(created.body).repo).toBe("personal");

    const pathAttempt = await viaProxy(rig, "POST", "/api/tasks", command(rig, owner), JSON.stringify({ goal: "raw path denied", repoPath: repoRoot }));
    expect(pathAttempt.status).toBe(403);
    expect(pathAttempt.body).not.toContain(repoRoot);

    const local = await fetch(`http://127.0.0.1:${rig.localPort}/api/workspace`, { headers: rig.bearer() });
    expect(local.status).toBe(200);
    expect((await local.json() as { repoAllowlist: string[] }).repoAllowlist).toContain(repoRoot);
  }, 30_000);
});
