import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "../../web/src/api.js";
import { runIdeas } from "../src/ideas.js";
import { bearer, bootPlane, type Plane } from "./helpers.js";

const run = promisify(execFile);
const bin = fileURLToPath(new URL("../bin/aos.mjs", import.meta.url));
let plane: Plane | undefined;

afterEach(async () => {
  vi.unstubAllGlobals();
  const running = plane;
  plane = undefined;
  await running?.close();
});

it("the real aos bin reads and filters a draft saved by the Web client", async () => {
  const running = plane = await bootPlane();
  const id = randomUUID();
  const originalFetch = fetch;
  vi.stubGlobal("fetch", (input: string, init?: RequestInit) =>
    originalFetch(new URL(input, running.origin), {
      ...init, headers: { ...init?.headers, authorization: `Bearer ${bearer(running)}` },
    }));
  const draft = {
    title: "Plan an overnight run", goal: "Compare the two windows", success: "Both estimates are visible",
    question: "What about weekends?", referenceUrl: "https://example.com/reference",
  };
  const created = await api.saveMissionIdea(id, { ...draft, stage: "idea", expectedRevision: 0 });
  const call = (args: string[]) => run(process.execPath, [bin, "ideas", ...args], {
    env: { ...process.env, AGENT_PLANE_HOME: running.home, AGENT_PLANE_WORKSPACE: "personal", AOS_API_URL: running.origin, AOS_CREDENTIAL_FILE: undefined },
  });
  expect((await call(["ls"])).stdout).toContain(draft.title);
  expect(JSON.parse((await call(["show", id, "--json"])).stdout)).toEqual(created);
  const edited = await api.saveMissionIdea(id, { ...draft, stage: "ready_to_plan", expectedRevision: created.revision });
  expect(JSON.parse((await call(["ls", "--stage", "idea", "--json"])).stdout)).toEqual([]);
  expect(JSON.parse((await call(["ls", "--stage", "ready_to_plan", "--json"])).stdout)).toEqual([edited]);
  await expect(call(["show", "missing"])).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("No mission idea") });
  expect(running.built.tasks.list()).toHaveLength(0);
}, 30_000);

it("rejects invalid options before connecting and shows help without a credential", async () => {
  const deps = { connect: vi.fn(), out: vi.fn(), err: vi.fn() };
  expect(await runIdeas(["ls", "--stage", "missing"], deps)).toBe(2);
  expect(await runIdeas(["show", "id", "--stage", "idea"], deps)).toBe(2);
  expect(await runIdeas(["--help"], deps)).toBe(0);
  expect(deps.out).toHaveBeenCalledWith(expect.stringContaining("commands.write"));
  expect(deps.connect).not.toHaveBeenCalled();
});
