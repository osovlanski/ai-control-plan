import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { credentialPath, rotateCredential } from "../../api/src/auth/credential-file.js";
import { api } from "../../web/src/api.js";
import { httpClient } from "../src/client.js";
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

it("the real aos bin creates and edits Web drafts without overwriting a newer revision", async () => {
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
  const call = (args: string[]) => run(process.execPath, [bin, "ideas", ...args], {
    env: { ...process.env, AGENT_PLANE_HOME: running.home, AGENT_PLANE_WORKSPACE: "personal", AOS_API_URL: running.origin, AOS_CREDENTIAL_FILE: undefined },
  });
  const add = ["add", "--id", id, "--title", draft.title, "--goal", draft.goal,
    "--success", draft.success, "--question", draft.question, "--reference-url", draft.referenceUrl, "--json"];
  const created = JSON.parse((await call(add)).stdout);
  expect(created).toMatchObject({ ...draft, stage: "idea", id, revision: 1 });
  expect(await api.missionIdeas()).toEqual([created]);
  expect(JSON.parse((await call(["preview", id, "--json"])).stdout)).toEqual({
    ideaId: id, revision: 1, stage: "idea", ...draft,
  });
  expect(JSON.parse((await call(add)).stdout)).toEqual(created);
  const cliEdited = JSON.parse((await call(["edit", id, "--stage", "needs_clarification", "--question", "", "--json"])).stdout);
  expect(cliEdited).toMatchObject({ ...draft, question: "", stage: "needs_clarification", revision: 2 });
  expect(await api.missionIdeas()).toEqual([cliEdited]);
  expect((await call(["ls"])).stdout).toContain(draft.title);
  expect(JSON.parse((await call(["show", id, "--json"])).stdout)).toEqual(cliEdited);
  const edited = await api.saveMissionIdea(id, { ...draft, stage: "ready_to_plan", expectedRevision: cliEdited.revision });
  await expect(call(["edit", id, "--revision", "2", "--goal", "Stale edit"])).rejects.toMatchObject({
    code: 1, stderr: expect.stringContaining("The idea changed"),
  });
  expect(await api.missionIdeas()).toEqual([edited]);
  expect(JSON.parse((await call(["ls", "--stage", "idea", "--json"])).stdout)).toEqual([]);
  expect(JSON.parse((await call(["ls", "--stage", "ready_to_plan", "--search", "  WEEKENDS  ", "--json"])).stdout)).toEqual([edited]);
  expect(JSON.parse((await call(["ls", "--search", "No matching idea", "--json"])).stdout)).toEqual([]);
  await expect(call(["show", "missing"])).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("No mission idea") });
  expect(running.built.tasks.list()).toHaveLength(0);
}, 30_000);

it("rejects invalid options before connecting and shows help without a credential", async () => {
  const deps = { connect: vi.fn(), out: vi.fn(), err: vi.fn() };
  expect(await runIdeas(["ls", "--stage", "missing"], deps)).toBe(2);
  expect(await runIdeas(["show", "id", "--stage", "idea"], deps)).toBe(2);
  expect(await runIdeas(["show", "id", "--search", "weekends"], deps)).toBe(2);
  expect(await runIdeas(["tasks"], deps)).toBe(2);
  expect(await runIdeas(["create-task"], deps)).toBe(2);
  expect(await runIdeas(["create-task", "id", "--idempotency-key", "short"], deps)).toBe(2);
  expect(await runIdeas(["show", "id", "--idempotency-key", randomUUID()], deps)).toBe(2);
  expect(await runIdeas(["--help"], deps)).toBe(0);
  expect(deps.out).toHaveBeenCalledWith(expect.stringContaining("tasks <idea-id> [--json]"));
  expect(deps.out).toHaveBeenCalledWith(expect.stringContaining("commands.write"));
  expect(deps.connect).not.toHaveBeenCalled();
});

it("the real aos bin lists only the exact idea's task links with their saved revisions", async () => {
  const running = plane = await bootPlane();
  const ideaId = randomUUID();
  const otherId = randomUUID();
  const headers = { authorization: `Bearer ${bearer(running)}` };
  const { app } = running.built;
  const save = (id: string, expectedRevision: number, goal: string) => app.inject({
    method: "PUT", url: `/api/mission-ideas/${id}`, headers,
    payload: { title: "Plan a task", goal, stage: "idea", success: "", question: "", referenceUrl: "", expectedRevision },
  });
  const createTask = async (id: string, goal: string): Promise<string> => {
    const created = await app.inject({
      method: "POST", url: "/api/tasks", headers, payload: { goal, sourceIdea: { ideaId: id, revision: 1 } },
    });
    expect(created.statusCode, created.body).toBe(201);
    return created.json().taskId;
  };
  const call = (...args: string[]) => run(process.execPath, [bin, "ideas", "tasks", ...args], {
    env: { ...process.env, AGENT_PLANE_HOME: running.home, AGENT_PLANE_WORKSPACE: "personal", AOS_API_URL: running.origin, AOS_CREDENTIAL_FILE: undefined },
  });
  const goal = "Document the original plan";
  expect((await save(ideaId, 0, goal)).statusCode).toBe(200);
  expect((await save(otherId, 0, "Other plan")).statusCode).toBe(200);
  const taskId = await createTask(ideaId, goal);
  const otherTaskId = await createTask(otherId, "Other plan");
  const edited = await save(ideaId, 1, "Document the revised plan");
  expect(edited.statusCode, edited.body).toBe(200);
  expect(edited.json()).toMatchObject({ revision: 2 });

  const human = (await call(ideaId)).stdout;
  expect(human).toContain(`${taskId} · Revision 1 · ${goal}`);
  expect(human).not.toContain(otherTaskId);
  expect(JSON.parse((await call(ideaId, "--json")).stdout)).toEqual([{ taskId, goal, ideaId, revision: 1 }]);

  const prefix = ideaId.slice(0, -1);
  expect((await call(prefix)).stdout).toContain("No linked tasks");
  expect(JSON.parse((await call(prefix, "--json")).stdout)).toEqual([]);

  rotateCredential(credentialPath(join(running.home, "personal")), 60, ["commands.write"]);
  await expect(call(ideaId, "--json")).rejects.toMatchObject({
    code: 1, stdout: "", stderr: expect.stringContaining("HTTP 403: tasks.read required"),
  });
}, 30_000);

it("prints the generated key when the task committed but its response was lost", async () => {
  const running = plane = await bootPlane();
  const id = randomUUID();
  const secret = bearer(running);
  const client = httpClient(running.origin, secret);
  const path = `/api/mission-ideas/${id}`;
  const draft = { title: "Plan a task", goal: "Report the result",
    success: "A report exists", question: "", referenceUrl: "" };
  await client.request("PUT", path, { body: { ...draft, stage: "idea", expectedRevision: 0 } });
  const deps = { connect: vi.fn().mockReturnValue(client), out: vi.fn(), err: vi.fn() };
  expect(await runIdeas(["create-task", "missing"], deps)).toBe(1);
  expect(deps.err).toHaveBeenLastCalledWith(expect.stringContaining("No mission idea"));
  expect(await runIdeas(["create-task", id], deps)).toBe(1);
  expect(deps.err).toHaveBeenLastCalledWith(expect.stringContaining("requires ready_to_plan"));
  expect(running.built.tasks.list()).toHaveLength(0);

  await client.request("PUT", path, { body: { ...draft, stage: "ready_to_plan", expectedRevision: 1 } });
  const lossyClient = httpClient(running.origin, secret, async (url, init) => {
    const response = await fetch(url, init);
    if (init?.method === "POST") {
      expect(response.status).toBe(201);
      await response.text();
      throw new Error("Simulated response loss");
    }
    return response;
  });
  deps.connect.mockReturnValueOnce(lossyClient);
  expect(await runIdeas(["create-task", id, "--json"], deps)).toBe(1);
  expect(deps.out).not.toHaveBeenCalled();
  const error: string = deps.err.mock.lastCall?.[0];
  expect(error).toContain("Simulated response loss");
  const key = error.match(/--idempotency-key ([\w-]+)/)?.[1];
  expect(key).toBeDefined();
  const committed = running.built.tasks.list();
  expect(committed).toHaveLength(1);
  expect(await runIdeas(["create-task", id, "--json", "--idempotency-key", key!], deps)).toBe(0);
  expect(JSON.parse(deps.out.mock.lastCall?.[0])).toEqual({ taskId: committed[0]?.id });
  expect(running.built.tasks.list()).toHaveLength(1);

  rotateCredential(credentialPath(join(running.home, "personal")), 60, ["commands.write"]);
  deps.connect.mockReturnValue(httpClient(running.origin, bearer(running)));
  expect(await runIdeas(["create-task", id], deps)).toBe(1);
  expect(deps.err).toHaveBeenLastCalledWith(expect.stringContaining("HTTP 403: tasks.create required"));
  expect(running.built.tasks.list()).toHaveLength(1);
});
