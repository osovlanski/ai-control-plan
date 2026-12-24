import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";
import { aos, bootPlane, TWO_FAKES, type Plane } from "./helpers.js";
import { WAIT_LIMIT_MS } from "../../../vitest.shared.js";

let plane: Plane | undefined;
let root: string | undefined;

afterEach(async () => {
  await plane?.close();
  plane = undefined;
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

it("binds task new to the explicit repository and agent lane and surfaces a plane 403 once", async () => {
  root = mkdtempSync(join(tmpdir(), "aos-task-create-"));
  const repoPath = join(root, "allowed repo");
  mkdirSync(repoPath);
  const running = plane = await bootPlane(TWO_FAKES + `
repoAllowlist: [${JSON.stringify(repoPath)}]
mcp:
  repos:
    test-repo: ${JSON.stringify(repoPath)}
execution:
  harnessModes: { single: true }
  agentUser:
    profilesRoot: ${JSON.stringify(join(root, "profiles"))}
    worktreesRoot: ${JSON.stringify(join(root, "worktrees"))}
    closeSchedule: ${JSON.stringify(join(root, "windows"))}
`);
  const goal = "Implement parser diagnostics";
  const bin = fileURLToPath(new URL("../bin/aos.mjs", import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath,
    [bin, "task", "new", goal, "--repo", "test-repo", "--run-as", "agent", "--json"], {
      cwd: root,
      env: { ...process.env, AGENT_PLANE_HOME: running.home, AGENT_PLANE_WORKSPACE: "personal", AOS_API_URL: running.origin, AOS_CREDENTIAL_FILE: undefined },
      timeout: WAIT_LIMIT_MS,
    });
  expect(running.built.tasks.get(JSON.parse(stdout).taskId)).toMatchObject({
    repo_path: repoPath, run_as: "agent", state: "CREATED",
  });

  const requests: Array<{ method?: string; path: string; body: unknown }> = [];
  const create = (...args: string[]) => aos(running, ["new", goal, "--json", ...args], {
    group: "task",
    fetchImpl(input, init) {
      requests.push({ method: init?.method, path: new URL(String(input)).pathname, body: JSON.parse(String(init?.body)) });
      return fetch(input, init);
    },
  });
  const suppliedPath = `${repoPath}/.`;
  const byPath = await create("--repo", suppliedPath, "--run-as", "agent");
  expect(byPath.code, byPath.err).toBe(0);
  expect(running.built.tasks.get(JSON.parse(byPath.out).taskId)).toMatchObject({ repo_path: suppliedPath, run_as: "agent" });

  const noRepo = await create();
  expect(noRepo.code, noRepo.err).toBe(0);
  expect(running.built.tasks.get(JSON.parse(noRepo.out).taskId)).toMatchObject({ repo_path: null, run_as: null });

  const refusedPath = join(root, "outside");
  const refused = await create("--repo", refusedPath, "--run-as", "agent");
  expect(refused).toEqual({
    code: 1, out: "",
    err: `aos task new: POST /api/tasks: HTTP 403: Repository ${refusedPath} is not in this workspace's allowlist`,
  });
  expect(requests).toEqual([
    { method: "POST", path: "/api/tasks", body: { goal, idempotencyKey: expect.any(String), repoPath: suppliedPath, runAs: "agent" } },
    { method: "POST", path: "/api/tasks", body: { goal, idempotencyKey: expect.any(String) } },
    { method: "POST", path: "/api/tasks", body: { goal, idempotencyKey: expect.any(String), repoPath: refusedPath, runAs: "agent" } },
  ]);
  expect(running.built.tasks.list()).toHaveLength(3);
});
