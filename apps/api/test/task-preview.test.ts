/**
 * POST /api/tasks/preview (API 2.57): what a create, its composition, its estimate and its plan would answer, with no
 * mission stored. The id it answers is the id the create then takes, so the digests a person read still hold.
 */
import { afterEach, describe, expect, it } from "vitest";
import { namedCredentialPath, readCredential, rotateNamedCredential } from "../src/auth/credential-file.js";
import type { MissionPreview } from "../src/modules/task-preview.js";
import { bootRig, reaches, type Rig, type RigOptions } from "./helpers/composer-cockpit.js";

let rig: Rig | undefined;
afterEach(async () => { await rig?.close(); rig = undefined; });

const boot = async (options: RigOptions = {}) => {
  rig = await bootRig({ assistants: { "fake-a": { provider: "fake" }, "fake-b": { provider: "fake" } }, requireRevision: true, ...options });
  return rig;
};
const post = async (url: string, payload: object, headers: Record<string, string> = rig!.auth()) => {
  const r = await rig!.built.app.inject({ method: "POST", url, headers, payload });
  return { status: r.statusCode, body: r.json() as Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
};
const preview = async (payload: object) => {
  const r = await post("/api/tasks/preview", payload);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body as unknown as MissionPreview;
};
/** Every table with its row count: a preview is allowed to change none of the plane's own. */
const counts = () => Object.fromEntries((rig!.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>)
  .map(({ name }) => [name, (rig!.db.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get() as { n: number }).n]));

const SPLIT = "Implement the quota helper, add regression tests, review the diff";

describe("a mission preview", () => {
  it("answers the route, composition, estimate and plan, and stores nothing", async () => {
    const r = await boot();
    await r.built.app.inject({ method: "POST", url: "/api/registry/sync", headers: r.auth() }); // the Cockpit cache is not the preview's
    await preview({ goal: "warm the registry cache", repoPath: r.repo });
    const before = counts();
    const p = await preview({ goal: "Fix the typo", repoPath: r.repo });
    expect(p.draftId).toMatch(/^AG-[0-9a-z]+$/);
    expect(p.explanation.chosen).toBe("fake-a");
    expect(p.composition).toMatchObject({ outcome: { status: "composed" }, compositionDigest: expect.stringMatching(/^sha256:/) });
    expect(p.composition).not.toHaveProperty("attemptId");
    expect(p.estimate).toMatchObject({ taskId: p.draftId, routing: { chosen: "fake-a" } });
    expect(p.plan).toMatchObject({ taskId: p.draftId, blockedBy: "not_splittable", subtaskIds: [] });
    expect(counts()).toEqual(before);
    expect(r.built.tasks.get(p.draftId)).toBeUndefined();
  });

  it("is what a create, compose and plan of the same mission answer", async () => {
    const r = await boot();
    const p = await preview({ goal: SPLIT, repoPath: r.repo });
    const created = await post("/api/tasks", { goal: SPLIT, repoPath: r.repo, draftId: p.draftId });
    expect(created).toMatchObject({ status: 201, body: { taskId: p.draftId } });
    const composed = await post(`/api/tasks/${p.draftId}/compose`, {});
    expect(composed.body.compositionDigest).toBe(p.composition!.compositionDigest);
    expect(composed.body.specDraft).toEqual(p.composition!.specDraft);
    const plan = await rig!.built.app.inject({ method: "GET", url: `/api/tasks/${p.draftId}/plan`, headers: r.auth() });
    expect(plan.json()).toEqual(p.plan);
    // The split approved from the preview is the split the plane makes.
    const split = await post(`/api/tasks/${p.draftId}/plan`, { planDigest: p.plan.planDigest });
    expect(split.status, JSON.stringify(split.body)).toBe(201);
    expect(split.body.parts.map((x: { phase: string }) => x.phase)).toEqual(p.plan.parts.map((x) => x.id));
  });

  it("can be created and run on exactly the digest it showed, and only once", async () => {
    const r = await boot();
    const p = await preview({ goal: "Fix the typo", repoPath: r.repo });
    const body = { goal: "Fix the typo", repoPath: r.repo, draftId: p.draftId, idempotencyKey: "preview-create-0001-FAKE" };
    expect((await post("/api/tasks", body)).status).toBe(201);
    const started = await post(`/api/tasks/${p.draftId}/start`, { confirm: { assistantId: "fake-a", compositionDigest: p.composition!.compositionDigest } });
    expect(started.status, JSON.stringify(started.body)).toBeLessThan(300);
    expect(await reaches(r.built, p.draftId, ["COMPLETED", "FAILED"])).toBe("COMPLETED");
    // A lost answer is the same mission; another create of the same preview is refused.
    expect(await post("/api/tasks", body)).toMatchObject({ status: 201, body: { taskId: p.draftId, replayed: true } });
    expect(await post("/api/tasks", { ...body, idempotencyKey: "preview-create-0002-FAKE" })).toMatchObject({ status: 409, body: { reason: "draft_used" } });
  });

  it("shows another agent on request, and says why a mission without a repository can't be composed", async () => {
    const r = await boot();
    const other = await preview({ goal: "Fix the typo", repoPath: r.repo, on: "fake-b" });
    expect(other.explanation.chosen).toBe("fake-b");
    expect(other.estimate.routing.chosen).toBe("fake-b");
    const bare = await preview({ goal: "Why is the sky blue?" });
    expect(bare.composition).toMatchObject({ outcome: { status: "skipped", reason: "no_repository" }, compositionDigest: null });
    expect(bare.explanation.chosen).toBe("fake-a");
  });

  it("answers the route alone when the composer is off, and prefers the agent the chat last ran on", async () => {
    const r = await boot({ enabled: false, requireRevision: false });
    const first = await post("/api/tasks", { goal: "Fix the typo", repoPath: r.repo });
    await post(`/api/tasks/${first.body.taskId}/start`, { assistantId: "fake-b" });
    await reaches(r.built, first.body.taskId as string, ["COMPLETED", "FAILED"]);
    const p = await preview({ goal: "And the other one", repoPath: r.repo, conversationId: first.body.taskId });
    expect(p.composition).toBeNull();
    expect(p.explanation.chosen).toBe("fake-b");
  });

  it("refuses what a create refuses, what only a create takes, and a made-up draft id", async () => {
    const r = await boot();
    for (const [payload, status] of [
      [{ goal: " " }, 400], [{ goal: "x", repoPath: "/not/allowed" }, 403], [{ goal: "x", profile: "best" }, 400], [{ goal: "x", runAs: "agent" }, 400],
      [{ goal: "x", on: "nobody" }, 400], [{ goal: "x", propose: true }, 400], [{ goal: "x", draftId: "AG-abcdefgh1" }, 400], [{ goal: "x", conversationId: "AG-none" }, 404],
    ] as const) expect((await post("/api/tasks/preview", payload)).status, JSON.stringify(payload)).toBe(status);
    for (const draftId of ["../../etc", "AG-", "AG-UPPERCASE1", "task-1", 7, null]) {
      expect(await post("/api/tasks", { goal: "x", repoPath: r.repo, draftId })).toMatchObject({ status: 400, body: { reason: "invalid_input" } });
    }
    expect((await r.built.app.inject({ method: "POST", url: "/api/tasks/preview", payload: { goal: "x" } })).statusCode).toBe(401);
  });

  it("does not give a narrow credential the routing evidence it cannot read otherwise", async () => {
    const r = await boot();
    r.config.mcp.repos.dogfood = r.repo;
    rotateNamedCredential(r.config.dir, "mcp", 0);
    const secret = readCredential(namedCredentialPath(r.config.dir, "mcp")).secrets.at(-1)!.secret;
    expect(await post("/api/tasks/preview", { goal: "x", repo: "dogfood" }, { authorization: `Bearer ${secret}` })).toMatchObject({ status: 403 });
  });
});
