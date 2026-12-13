# Compare one Plane run in shadow

Use a trusted, consistent **scratch SQLite backup** made with the SQLite backup API. A raw copy of a live database can omit committed WAL data. Keep the scratch directory private and writable for SQLite's temporary journal sidecars. The command opens the existing database read-only with query-only mode and a single read transaction. It runs no migrations, provider calls, scheduler, HTTP service or dispatch.

From the repository root, specify the singleton `workspace_identities.id` from the backup, typically a `ws_…` ID. A workspace display name such as `personal` is insufficient. Use that same ID in the target records. The lane is `plane` for a null `tasks.run_as`, or `agent` for an agent task.

```sh
pnpm --filter @agent-plane/api exec node --import tsx src/modules/operator-plane-shadow.ts \
  --db "$SCRATCH_DB" --workspace "$WORKSPACE_ID" --task "$TASK_ID" --run "$RUN_ID" --lane plane
```

Start with this command alone. Expect the recorded assistant, requested and resolved models, effort with source and runtime revision. Null means unknown. The result has no proposal without separate evidence and owner approvals. A Fable evaluation hint grants no access. A missing decision link also blocks ranking. The reader only follows `execution_attempts.session_id` to the matching decision for this task, lane and assistant. It never guesses from timestamps or the most recent route. Unsupported schema, wrong scope, parallel task, classifier disagreement and malformed inputs can stop the command with exit code 1.

For a qualified comparison add both optional arguments.

- `--evidence FILE` supplies a [PlaneEvidence](../apps/api/src/modules/operator-plane-shadow.ts) JSON object. Its `scope` contains exactly `workspace`, `task`, `run` and `lane` from the command. Provide a complete trusted inventory with resolutions, observations including denials, suite, trials, proposals, policy revision, boolean `preferLowerCost` and `remainingUsd` as a number, null for unknown or explicitly `"uncapped"`. Unknown blocks ranking.
- `--approvals FILE` supplies an independent JSON array of approved OperatorProposal records with unique references. The operator must establish authenticity and completeness outside this tool. Never derive this file from a candidate's proposals.

The [joint replay](operator-joint-routing.md) compares the recorded run against a hypothetical choice using the task intent, recorded eligibility and cost information, and assistant manifests and disable flags at backup time. Current evidence expiry is evaluated at invocation. The comparison cannot reconstruct historical login state, prove current live eligibility or authorize execution. The original intent stays local for classification. Output omits the goal, repository, transcript, account group and login revision. Treat identifiers in the report as private.

The [fixture](../apps/api/test/fixtures/operator-plane-shadow.ts) constructs a migrated scratch database and synthetic evidence for tests. Run `pnpm --filter @agent-plane/api exec vitest run test/operator-plane-shadow.test.ts`.

## Missing historical decisions

Inspect `recorded.binding` on a consistent backup. Migration 058 introduced execution attempts on 2026-11-25 in commit 0a3465f. It did not reconstruct past routing decisions. The local application date can be later. The report compares the run start with the database's own schema_migrations.applied_at for that file.

- `bound` identifies the exact session, task, lane, assistant and decision join.
- `before-migration-058` indicates that a run with no linked attempt started before this database recorded 058. Check clock and restore history before attributing cause.
- `missing-attempt` warrants inspecting the launch path. Harness binds sessions in session-store and legacy runs bind in orchestrator. `unknown-attempt-era` means the dates cannot classify the gap.
- `missing-decision` means an attempt exists without a routing decision ID. `decision-mismatch` means the reference cannot be joined within scope.

Only the bound case can supply routing candidates. Never infer a decision from the nearest timestamp or backfill historical links from this report.

For new direct starts, the Harness carries the exact execution request routing reference into the held attempt. Legacy direct starts use the caller's explicit reference. The decision must match both task and chosen assistant. Missing, malformed or mismatched references cannot fill the field. A preexisting reservation keeps its decision. Historical rows, candidate groups and dispatch routing are unchanged.
