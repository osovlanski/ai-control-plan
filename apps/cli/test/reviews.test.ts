import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { COMMAND_ROUTES } from "../src/task.js";
import { aos, bearer, bootPlane, type Plane } from "./helpers.js";
import { WAIT_LIMIT_MS } from "../../../vitest.shared.js";

let plane: Plane | undefined;
let repo: string;
afterEach(async () => { await plane?.close(); plane = undefined; rmSync(repo, { recursive: true, force: true }); });

it("asks for a review, then for a fix of its findings, over the routes it declares", async () => {
  repo = mkdtempSync(join(tmpdir(), "aos-reviews-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" });
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  writeFileSync(join(repo, "README"), "base\n");
  git("add", ".");
  git("commit", "-qm", "base");
  plane = await bootPlane(`assistants:
  work: { provider: fake, options: { harness: claude-code, reviewIsolation: true } }
  read: { provider: fake, options: { harness: codex, reviewIsolation: true } }
repoAllowlist: [ ${repo} ]
execution: { harnessModes: { single: true } }
`);
  const { built } = plane;
  const report = { schema: "review-report/1", summary: "One word is wrong.", coverage: ["f.txt"], limitations: [], score: null, criteria: [{ id: "C1", status: "met", note: "" }],
    findings: [{ id: "F1", severity: "blocking", file: "f.txt", line: 1, claim: "Wrong word.", failureScenario: "It reads wrong.", evidence: "reasoned" }] };
  const id = built.tasks.create({ goal: `Add it [FAKE:WRITE:f.txt] [FAKE:REVIEW:${JSON.stringify(report)}]`, repoPath: repo }).taskId;
  const started = await built.app.inject({ method: "POST", url: `/api/tasks/${id}/start`, headers: { authorization: `Bearer ${bearer(plane)}` }, payload: { assistantId: "work" } });
  expect(started.statusCode, started.body).toBe(200);
  await built.orchestrator.waitForSettled(id);
  await built.orchestrator.settled(id);

  const seen: string[] = [];
  const fetchImpl: typeof fetch = (input, init) => {
    seen.push(`${init?.method ?? "GET"} ${new URL(String(input)).pathname.replace(`/${id}/`, "/:id/").replace(/\/rev_[\w-]+/, "/:id")}`);
    return fetch(input, init);
  };
  const task = (...argv: string[]) => aos(plane!, argv, { group: "task", fetchImpl });

  expect(await task("fix", id)).toMatchObject({ code: 1, err: expect.stringContaining(`aos task review ${id}`) as unknown }); // nothing to fix yet
  seen.length = 0;
  const review = await task("review", id);
  expect(review, review.err).toMatchObject({ code: 0, out: expect.stringMatching(/^Review task AG-\S+ · read\n/) as unknown });
  expect(seen).toEqual([...COMMAND_ROUTES.review!]);
  await vi.waitFor(async () => expect((await task("reviews", id)).out).toContain(`to fix this: aos task fix ${id}`), { timeout: WAIT_LIMIT_MS });

  seen.length = 0;
  const fix = await task("fix", id, "--json");
  expect(fix, fix.err).toMatchObject({ code: 0 });
  expect(seen).toEqual([...COMMAND_ROUTES.fix!]);
  const { fixTaskId, assistantId } = JSON.parse(fix.out) as { fixTaskId: string; assistantId: string };
  expect(assistantId).toBe("work");
  expect(await task("fix", id)).toMatchObject({ code: 1, err: expect.stringContaining("already asked for") as unknown });
  await built.orchestrator.waitForSettled(fixTaskId);
  expect((await task("reviews", fixTaskId)).out).toContain(`fixes what round 1 found in ${id}`);

  // The loop goes on from the fix, whose review repeats the finding: no progress, so it stops by itself.
  seen.length = 0;
  const loop = await task("review-loop", id);
  expect(loop, loop.err).toMatchObject({ code: 0, out: expect.stringContaining(`the work is in task ${fixTaskId}`) as unknown });
  expect(seen).toEqual([...COMMAND_ROUTES["review-loop"]!]);
  expect(await task("review-loop", id)).toMatchObject({ code: 1, err: expect.stringContaining("already running") as unknown });
  await vi.waitFor(async () => expect((await task("reviews", id)).out).toContain("Review loop STOPPED: a fix left as many blocking findings as before · 1 of 3 reviews started"), { timeout: WAIT_LIMIT_MS });
  seen.length = 0;
  expect(await task("review-loop", id, "--stop")).toMatchObject({ code: 1, err: expect.stringContaining("no review loop is running") as unknown });
  expect(seen).toEqual([...COMMAND_ROUTES["review-loop --stop"]!]);
  expect(await task("review", id, "--stop")).toMatchObject({ code: 2 });
});
