import type { ResolvedConfig } from "../config.js";
import type { Db } from "../db/index.js";
import { readAdmission, recordAdmission } from "../db/workspace-admission.js";
import { detectRestore } from "./autopilot-restore.js";

/**
 * Agentic OS D-3: what a guarded plane may do at boot. Asked before the server is built, because building it already
 * writes.
 *
 * `diagnostics`: the state is missing, damaged or sealed. Nothing is recovered, probed or started.
 * `ordinary`: the state is readable. Recovery may record what happened; every new start still proves its own ticket.
 */
export function admissionBootMode(db: Db, config: Pick<ResolvedConfig, "dir" | "workspace">, now: () => Date, log: (message: string) => void): "ordinary" | "diagnostics" {
  detectRestore(db, config.dir, now, log);
  try {
    if (renewAfterRestore(db, config.workspace)) log("workspace admission: the database was restored, so the workspace is held until an operator reopens it");
    return readAdmission(db, config.workspace).phase === "sealed" ? "diagnostics" : "ordinary";
  } catch (err) {
    log(`workspace admission: the state is missing or damaged (${err instanceof Error ? err.message : String(err)}); serving diagnostics only`);
    return "diagnostics";
  }
}

/**
 * A backup holds an older position, which the workspace may since have passed. Once per recorded restore: a fresh
 * epoch, so nothing from either history fits it, and no longer open. The recorded restore decides, not the marker
 * file, so a crash between the two is repaired by the next boot. Throws when the state is not readable.
 */
function renewAfterRestore(db: Db, workspace: string): boolean {
  const restore = db.prepare("SELECT id FROM autopilot_restores ORDER BY rowid DESC LIMIT 1").get() as { id: string } | undefined;
  if (!restore) return false;
  const operation = `restore-${restore.id}`;
  if (db.prepare("SELECT 1 FROM admission_audit WHERE operation = ?").get(operation)) return false;
  recordAdmission(db, { workspace, operation, actor: "plane", reason: "database-restored", action: "restore", expected: readAdmission(db, workspace) });
  return true;
}
