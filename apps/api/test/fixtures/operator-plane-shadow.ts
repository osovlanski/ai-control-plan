import { openDb } from "../../src/db/index.js";
import type { PlaneEvidence, PlaneScope } from "../../src/modules/operator-plane-shadow.js";
import { jointFixture } from "./operator-joint-routing.js";

export function planeFixture(file: string) {
  const input = jointFixture();
  const { workspace, nowMs, inventory, observations, trials, proposals, suite, policyRevision, assistants } = input;
  const scope: PlaneScope = { workspace, task: input.request.taskId, run: "fake-run", lane: "plane" };
  const evidence: PlaneEvidence = { scope, inventory, observations, trials, proposals, suite, policyRevision,
    remainingUsd: "uncapped", preferLowerCost: false };
  const approvals = [...input.ownerApprovals.values()];
  const at = new Date(nowMs).toISOString();
  const id = assistants[0]!.id;
  const db = openDb(file);
  try {
    db.prepare("INSERT INTO workspace_identities VALUES(1,?,?)").run(workspace, at);
    for (const a of assistants) {
      db.prepare("INSERT INTO assistants(id,provider,manifest) VALUES(?,?,?)")
        .run(a.id, a.manifest!.provider, JSON.stringify(a.manifest));
    }
    db.prepare("INSERT INTO tasks(id,goal,envelope,intent_json,created_at,updated_at) VALUES(?,?,'{}',?,?,?)")
      .run(scope.task, input.intent.goal, JSON.stringify(input.intent), at, at);
    db.prepare(`INSERT INTO runs(id,task_id,assistant_id,state,started_at,ended_at,model_requested,model_resolved,
      harness_cli_version) VALUES(?,?,?,'ENDED_OK',?,?,'opus','fake-opus','2.1.322')`).run(scope.run, scope.task, id, at, at);
    const explanation = { chosen: id, ruleFired: "FAKE-rule-not-real",
      candidates: assistants.map(a => ({ assistantId: a.id, passedFilters: true, filterFailures: [] })) };
    db.prepare("INSERT INTO routing_decisions(task_id,chosen_assistant_id,explanation,at) VALUES(?,?,?,?)")
      .run(scope.task, id, JSON.stringify(explanation), at);
    db.prepare(`INSERT INTO execution_attempts(attempt_id,task_id,kind,execution_path,assistant_id,routing_decision_id,
      run_as,account_source,queue_key,state,session_id,entered_at,entered_boot_id,exit_proof,created_at,updated_at)
      VALUES('fake-attempt',?,'direct','harness',?,1,'plane','none',?,'settled',?,?,'fake-boot','cgroup_empty',?,?)`)
      .run(scope.task, id, at, scope.run, at, at, at);
  } finally {
    db.close();
  }
  return { scope, evidence, approvals, nowMs };
}
