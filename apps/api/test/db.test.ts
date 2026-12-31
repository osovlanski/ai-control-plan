import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { appliedMigrations, migrate, openDb, type Db } from "../src/db/index.js";

let dir: string;
let db: Db;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-plane-db-"));
  db = openDb(join(dir, "test.db"));
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("migrations", () => {
  it("applies every migration on disk, in order, and is idempotent", () => {
    // Derived from the migrations directory rather than a hardcoded list: this
    // test is about ordering and idempotency, and hardcoding the set made it
    // fail for no real reason in three consecutive phases.
    const onDisk = readdirSync(new URL("../src/db/migrations", import.meta.url))
      .filter((f) => f.endsWith(".sql"))
      .sort();
    expect(onDisk.length).toBeGreaterThan(0);
    expect(new Set(onDisk.map((name) => name.split("_")[0])).size).toBe(onDisk.length);
    expect(appliedMigrations(db)).toEqual(onDisk);

    const again = openDb(join(dir, "test.db"));
    expect(appliedMigrations(again)).toEqual(onDisk); // re-opening applies nothing new
    again.close();
  });

  it("upgrades main's decision schema without changing existing records", () => {
    const migrations = new URL("../src/db/migrations/", import.meta.url);
    const baselineDir = mkdtempSync(join(dir, "main-migrations-"));
    for (const name of readdirSync(migrations).filter((name) => /^0(?:0\d|1\d|2[0-7])_/.test(name))) {
      copyFileSync(new URL(name, migrations), join(baselineDir, name));
    }
    const baseline = new Database(join(dir, "upgrade.db"));
    try {
      baseline.pragma("foreign_keys = ON");
      expect(migrate(baseline, baselineDir)).toHaveLength(27);
      baseline.prepare(`INSERT INTO decision_records
        (site, provider, question_set_hash, answers_json, latency_ms, mode, created_at)
        VALUES ('tool-gate', 'rules', 'test-hash', '{}', 0, 'shadow', '2026-09-24')`).run();
      const record = baseline.prepare("SELECT * FROM decision_records").get();
      expect(migrate(baseline)).toEqual(["028_session_input.sql", "029_session_input_commands.sql", "030_approval_settled_reason.sql", "031_task_classifier.sql", "032_registry_federation.sql", "033_composition.sql", "034_composition_attempts.sql", "035_run_model_requested_source.sql", "036_usage_run_link.sql", "037_asset_usage.sql", "038_asset_shadow_log.sql", "039_memory_proposals.sql", "040_memory_shadow.sql", "041_run_harness_cli_version.sql", "042_task_run_as.sql", "043_autopilot_core.sql", "044_acceptance_runs.sql", "045_autopilot_publications.sql", "046_autopilot_reservations.sql", "047_autopilot_requeue.sql", "048_autopilot_heartbeats.sql", "049_autopilot_restores.sql", "050_autopilot_external_resolutions.sql", "051_runtime_lifecycle.sql", "052_task_links.sql", "053_autopilot_work_base.sql", "054_idempotency_records.sql", "055_remote_auth.sql", "056_run_estimates.sql", "057_run_effort.sql", "058_execution_attempts.sql", "059_attempt_guards.sql", "060_attempt_incarnation.sql", "061_mission_ideas.sql", "062_mission_idea_task_links.sql", "063_task_parent.sql", "064_remote_auth_audience.sql", "065_read_only_pass_records.sql", "066_task_conversation.sql", "067_schedule_skipped_cap.sql", "068_registry_observation_order.sql", "069_workspace_admission.sql", "070_admission_permits.sql", "071_admission_start_permits.sql", "072_task_judge_spend.sql", "073_task_reviews.sql", "074_review_fixes.sql", "075_model_price_readings.sql", "076_review_loops.sql", "077_approval_answers.sql", "078_small_task_shadow.sql", "079_app_approvals.sql", "080_mission_places.sql", "081_result_decisions.sql", "082_mission_follows.sql", "083_mission_follow_checks.sql", "084_task_size_answers.sql", "085_mission_follow_fixes.sql"]);
      // 031 adds `rules_json`; an existing record gets NULL, never a backfilled rule.
      expect(baseline.prepare("SELECT * FROM decision_records").get()).toEqual({ ...(record as object), rules_json: null });
      expect(baseline.prepare("SELECT COUNT(*) AS n FROM session_inputs").get()).toEqual({ n: 0 });
      expect(migrate(baseline)).toEqual([]);
    } finally {
      baseline.close();
    }
  });

  it("gives a database that already has 037 and 039 exactly 038, the reserved number that landed after 039", () => {
    // O6 S5 shipped 039 while 038 was reserved for M6 S4: such a database must still gain 038,
    // because the runner applies by name, not by highest number.
    const migrations = new URL("../src/db/migrations/", import.meta.url);
    const before038 = mkdtempSync(join(dir, "pre-038-migrations-"));
    const onDisk = readdirSync(migrations).filter((f) => f.endsWith(".sql")).sort();
    for (const name of onDisk.filter((n) => n !== "038_asset_shadow_log.sql")) copyFileSync(new URL(name, migrations), join(before038, name));
    const upgraded = new Database(join(dir, "pre-038.db"));
    try {
      upgraded.pragma("foreign_keys = ON");
      const first = migrate(upgraded, before038);
      expect(first).toContain("037_asset_usage.sql");
      expect(first).toContain("039_memory_proposals.sql");
      expect(first).not.toContain("038_asset_shadow_log.sql");
      expect(migrate(upgraded)).toEqual(["038_asset_shadow_log.sql"]);
      expect(appliedMigrations(upgraded)).toEqual(onDisk);
      expect(upgraded.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'asset_shadow_log'").get()).toEqual({ name: "asset_shadow_log" });
      expect(migrate(upgraded)).toEqual([]);
    } finally {
      upgraded.close();
    }
  });

  it("041 adds runs.harness_cli_version as a nullable column and leaves existing runs NULL (K13 A2)", () => {
    const migrations = new URL("../src/db/migrations/", import.meta.url);
    const before041 = mkdtempSync(join(dir, "pre-041-migrations-"));
    for (const name of readdirSync(migrations).filter((f) => f.endsWith(".sql") && f !== "041_run_harness_cli_version.sql")) {
      copyFileSync(new URL(name, migrations), join(before041, name));
    }
    const upgraded = new Database(join(dir, "pre-041.db"));
    try {
      upgraded.pragma("foreign_keys = ON");
      expect(migrate(upgraded, before041)).not.toContain("041_run_harness_cli_version.sql");
      expect(upgraded.prepare("SELECT name FROM pragma_table_info('runs') WHERE name = 'harness_cli_version'").get()).toBeUndefined();
      upgraded.prepare("INSERT INTO assistants (id, provider) VALUES ('a1','fake')").run();
      upgraded.prepare("INSERT INTO tasks (id, goal, envelope, created_at, updated_at) VALUES ('AG-1','g','{}','t','t')").run();
      upgraded.prepare("INSERT INTO runs (id, task_id, assistant_id, state, started_at) VALUES ('run-old','AG-1','a1','COMPLETED','t')").run();
      expect(migrate(upgraded)).toEqual(["041_run_harness_cli_version.sql"]);
      // Forward only: a run recorded before 041 never had its CLI version captured, so it stays unknown.
      expect(upgraded.prepare("SELECT harness_cli_version FROM runs WHERE id = 'run-old'").get()).toEqual({ harness_cli_version: null });
      const column = upgraded.prepare("SELECT type, \"notnull\" AS nn, dflt_value FROM pragma_table_info('runs') WHERE name = 'harness_cli_version'").get();
      expect(column).toEqual({ type: "TEXT", nn: 0, dflt_value: null });
    } finally {
      upgraded.close();
    }
  });

  it("creates the full domain model", () => {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((r) => (r as { name: string }).name);
    expect(tables).toEqual([
      "acceptance_runs",
      "admission_audit", "admission_permits",
      "agent_specs",
      "app_approvals",
      "approval_replies",
      "approvals",
      "asset_shadow_log",
      "asset_usage",
      "asset_usage_m1",
      "asset_usage_sessions",
      "assistants",
      "attempt_requirements",
      "autopilot_attempts",
      "autopilot_billing_attestations",
      "autopilot_externals",
      "autopilot_heartbeats",
      "autopilot_publication_duplicates",
      "autopilot_publication_mutations",
      "autopilot_publications",
      "autopilot_restores",
      "autopilot_runtime",
      "autopilot_sessions",
      "autopilot_state",
      "autopilot_window_charges",
      "autopilot_windows",
      "bootstrap_jti",
      "capability_changes",
      "capability_probes",
      "checkpoints",
      "comparisons",
      "composition_attempts",
      "composition_decisions",
      "composition_opt_ins",
      "cooldowns",
      "decision_records",
      "dispatches",
      "event_archives",
      "events",
      "execution_attempts",
      "execution_requests",
      "execution_results",
      "guard_directives",
      "handoff_envelopes",
      "handoffs",
      "idempotency_records",
      "memory_bundle_snapshots",
      "memory_proposal_sessions",
      "memory_proposals",
      "memory_shadow_log",
      "memory_sync_state",
      "mission_follow_checks", "mission_follow_fixes", "mission_follow_sends", "mission_follows", "mission_idea_task_links",
      "mission_ideas", "mission_places",
      "model_catalog",
      "model_catalog_refresh",
      "model_price_readings", "model_prices",
      "plane_incarnations", "pull_request_later",
      "quota_probes",
      "quota_snapshots",
      "read_only_pass_records",
      "registry_asset_changes",
      "registry_assets",
      "registry_snapshot_assets",
      "registry_snapshots",
      "registry_sync_state",
      "remote_auth_limits",
      "remote_login_transactions",
      "remote_sessions",
      "repository_identities",
      "repository_identity_observations",
      "resource_claims", "result_decisions",
      "review_loop_tasks", "review_loops",
      "routing_decisions",
      "run_estimates",
      "runs",
      "runtime_conformance",
      "schedule_occurrences",
      "scheduler_events",
      "scheduler_state",
      "schedules",
      "schema_migrations",
      "session_input_attempts",
      "session_input_events",
      "session_inputs",
      "small_task_shadow",
      "task_decisions",
      "task_judge_spend",
      "task_links",
      "task_review_fixes", "task_reviews", "task_size_answers",
      "tasks",
      "usage_records",
      "verification_plan_revisions",
      "verification_runs",
      "wait_conditions",
      "workspace_admission",
      "workspace_identities",
      "worktree_identities",
    ]);
  });

  it("enforces the load-bearing Task 1..n Runs relationship", () => {
    db.prepare("INSERT INTO assistants (id, provider) VALUES ('personal-claude', 'anthropic')").run();
    db.prepare(
      "INSERT INTO tasks (id, goal, envelope, created_at, updated_at) VALUES ('AG-1', 'g', '{}', 't', 't')",
    ).run();
    const insertRun = db.prepare(
      "INSERT INTO runs (id, task_id, assistant_id, state, started_at) VALUES (?, 'AG-1', 'personal-claude', 'ACTIVE', 't')",
    );
    insertRun.run("run-a");
    insertRun.run("run-b"); // failover creates a second run on the same task
    expect(db.prepare("SELECT COUNT(*) AS n FROM runs WHERE task_id='AG-1'").get()).toEqual({ n: 2 });

    // FK enforcement: a run cannot reference a missing task
    expect(() =>
      db
        .prepare("INSERT INTO runs (id, task_id, assistant_id, state, started_at) VALUES ('run-c', 'AG-404', 'personal-claude', 'ACTIVE', 't')")
        .run(),
    ).toThrow();
  });

  it("keeps events append-only-unique per run", () => {
    db.prepare("INSERT INTO assistants (id, provider) VALUES ('a', 'openai')").run();
    db.prepare("INSERT INTO tasks (id, goal, envelope, created_at, updated_at) VALUES ('AG-2', 'g', '{}', 't', 't')").run();
    db.prepare("INSERT INTO runs (id, task_id, assistant_id, state, started_at) VALUES ('r1', 'AG-2', 'a', 'ACTIVE', 't')").run();
    const insert = db.prepare("INSERT INTO events (run_id, seq, ts, type, summary) VALUES ('r1', ?, 't', 'message', 's')");
    insert.run(1);
    insert.run(2);
    expect(() => insert.run(2)).toThrow(); // duplicate seq in a run is rejected
  });
});
