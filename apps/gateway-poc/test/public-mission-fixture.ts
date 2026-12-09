import { join } from "node:path";
import type { RemoteRig } from "../../api/test/helpers/remote-rig.js";

const fake = "FAKE-credential-not-real";
export const sessionId = (n: number) => `es_00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
export const missionFixtureTime = "2026-12-09T00:00:00.000Z";

export function seedMissions(rig: RemoteRig) {
  const { db, home, config, built } = rig;
  const repo = join(home, "repo");
  const privateRepo = join(home, "private-repo");
  config.repoAllowlist.push(repo, privateRepo);
  config.mcp.repos.example = repo;
  const { taskId } = built.tasks.create({ goal: `private transcript ${fake} ${repo}`, repoPath: repo });
  const hidden = built.tasks.create({ goal: fake, repoPath: privateRepo }).taskId;
  const childPath = built.tasks.create({ goal: fake, repoPath: join(repo, "nested") }).taskId;
  const withoutRepo = built.tasks.create({ goal: fake }).taskId;
  db.prepare(`INSERT INTO routing_decisions (task_id, chosen_assistant_id, explanation, at) VALUES (?, 'fake-claude', ?, ?)`)
    .run(taskId, JSON.stringify({ ruleFired: `prefer-same: ${fake}`, candidates: [{ internalConfig: repo }] }), missionFixtureTime);
  db.prepare("INSERT INTO workspace_identities VALUES (1, 'test-workspace', ?)").run(missionFixtureTime);
  db.prepare("INSERT INTO repository_identities VALUES (?, 'test-workspace', ?, NULL, ?)").run("visible", join(repo, ".git"), missionFixtureTime);
  db.prepare("INSERT INTO repository_identities VALUES (?, 'test-workspace', ?, NULL, ?)").run("hidden", join(privateRepo, ".git"), missionFixtureTime);
  for (const [n, task, requestTask, repository] of [
    [1, taskId, taskId, "visible"], [2, hidden, hidden, "hidden"],
    [3, taskId, hidden, "visible"], [4, taskId, taskId, "hidden"],
  ] as const) {
    const requestId = `request-${n}`;
    db.prepare(`INSERT INTO execution_requests
      (id, task_id, attempt, assistant_id, routing_decision_ref, request_fingerprint, fingerprint_algorithm, prompt_source,
       rendered_prompt_digest, policy, verification, origin, canonical_projection, created_at, target_kind, workspace_id, repository_id)
      VALUES (?, ?, 1, 'fake-claude', 'decision', 'fingerprint', 'algorithm', 'fresh', 'digest',
       '{}', '[]', '{"kind":"fresh"}', '{}', ?, 'repository', 'test-workspace', ?)`)
      .run(requestId, requestTask, missionFixtureTime, repository);
    db.prepare(`INSERT INTO runs (id, task_id, assistant_id, provider_session_ref, state, started_at, ended_at, execution_request_id, session_state)
      VALUES (?, ?, 'fake-claude', ?, 'ENDED_OK', ?, ?, ?, 'COMPLETED')`)
      .run(sessionId(n), task, fake, missionFixtureTime, missionFixtureTime, requestId);
  }
  const id = "plan-one";
  const fingerprintAlgorithm = "sha256-canonical-verification-plan-v1";
  const plan = { schemaVersion: 1, planRevisionId: id, revision: 1, planFingerprint: "fingerprint",
    fingerprintAlgorithm, checks: [{ command: fake }], decisions: [] };
  db.prepare(`INSERT INTO verification_plan_revisions (id, session_id, execution_request_id, revision, plan_fingerprint,
    fingerprint_algorithm, plan, reason, created_at) VALUES (?, ?, 'request-1', 1, 'fingerprint', ?, ?, 'initial', ?)`)
    .run(id, sessionId(1), fingerprintAlgorithm, JSON.stringify(plan), missionFixtureTime);
  db.prepare(`INSERT INTO verification_runs (id, session_id, execution_request_id, plan_revision_id,
    state, claim_token, claimed_at, evaluation, artifacts, created_at, updated_at)
    VALUES ('verification-one', ?, 'request-1', ?, 'completed', ?, ?, ?, ?, ?, ?)`)
    .run(sessionId(1), id, fake, missionFixtureTime, JSON.stringify({ passed: true, checks: [{ transcript: fake }] }),
      JSON.stringify([{ path: privateRepo }]), missionFixtureTime, missionFixtureTime);
  return { taskId, hidden, childPath, withoutRepo, repo };
}
