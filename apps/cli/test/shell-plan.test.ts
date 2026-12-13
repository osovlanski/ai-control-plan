import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { jointFixture } from "../../api/test/fixtures/operator-joint-routing.js";
import { shellPlan } from "../src/shell-plan.js";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true }); });
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "plan-"));
  dirs.push(directory);
  const f = jointFixture();
  const ctx = { directory, workspace: f.workspace, lane: f.runAs, repo: "app" };
  const snapshot = { ...f, observedAt: new Date(f.nowMs).toISOString(), repo: "app",
    repoPathAllowed: true, remainingUsd: "uncapped", cooldowns: [] };
  const save = () => {
    writeFileSync(join(directory, "snapshot.json"), JSON.stringify(snapshot));
    writeFileSync(join(directory, "approvals.json"), JSON.stringify([...f.ownerApprovals.values()]));
  };
  save();
  const show = () => shellPlan("Fix the shell, add tests and review the implementation", ctx, f.nowMs);
  return { ctx, f, snapshot, save, show };
}

it("replays separate approved choices per phase without recommending execution", () => {
  const { ctx, snapshot, f, save, show } = fixture();
  const trial = { ...f.trials[0]!, taskKind: "review", trialId: "review" };
  const p = { ...f.proposals[0]!, taskKind: "review", approvalRef: "review", evidenceIds: ["review"] };
  snapshot.trials.push(trial);
  snapshot.proposals.push(p);
  f.ownerApprovals.set("review", p);
  save();
  const text = show();
  expect(text).toContain("code · fake-codex/fake-coder · effort high");
  expect(text).toContain("review (read-only) after tests · fake-claude/opus");
  expect(text).toContain("single · model withheld");
  expect(text).toContain("Recommendation none · no-baseline-route");
  expect(shellPlan("Fix the shell and add tests", ctx, f.nowMs)).toContain("Recommendation single · unknown-writes");
  expect(text).not.toContain("login-");
  const he = shellPlan("שפר את הממשק, הוסף בדיקות וסקור את המימוש", ctx, f.nowMs);
  expect(he).toContain("code · fake-codex/fake-coder");
  expect(he).toContain("review (read-only) after tests · fake-claude/opus");
  f.ownerApprovals.clear();
  save();
  expect(show()).not.toContain("fake-codex");
});

it.each(["workspace", "lane", "repo", "age", "future"])("rejects wrong %s", field => {
  const { ctx, f, snapshot, save, show } = fixture();
  if (field === "workspace") ctx.workspace = "wrong";
  if (field === "lane") ctx.lane = "agent";
  if (field === "repo") ctx.repo = "other";
  if (field === "age" || field === "future") snapshot.observedAt =
    new Date(f.nowMs + (field === "age" ? -300000 : 1)).toISOString();
  save();
  expect(show).toThrow();
});

it("respects current policy, unsupported access and an unknown budget", () => {
  const { snapshot, save, show } = fixture();
  snapshot.repoPathAllowed = false;
  save();
  expect(show()).toContain("Recommendation none");
  snapshot.repoPathAllowed = true;
  Object.assign(snapshot, { remainingUsd: null });
  save();
  expect(show()).toContain("Recommendation none");
  snapshot.remainingUsd = "uncapped";
  snapshot.observations = [];
  save();
  expect(show()).toContain("Recommendation none");
});
