import { createHash } from "node:crypto";
import { closeSync, constants, lstatSync, openSync, realpathSync } from "node:fs";
import { join } from "node:path";
import {
  isCaseResult, isOperatorProposal, isOperatorTrial, jcs, sameOperatorTarget,
  type CaseResult, type OperatorProposal, type OperatorTrial,
} from "@agent-plane/core";
import Database from "better-sqlite3";

export class InvalidReceiptError extends Error {}

const dimensions = ["mandatory", "safety", "quality", "availability", "reliability", "latency", "quota", "cost"] as const;
export interface EvidenceBatch {
  batchId: string;
  proposal: OperatorProposal;
  resolvedModel: string | null;
  suite: string;
  suiteHash: string;
  graderHash: string;
  manifestHash: string;
  tool: string;
  toolAccess: string;
  caseIds: string[];
  entries: { trial: OperatorTrial; result: CaseResult }[];
  windows: { windowId: string; startedAtMs: number; endedAtMs: number }[];
  observedAtMs: number;
  expiresAtMs: Record<typeof dimensions[number], number>;
}

const id = (value: string) => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,95}$/.test(value);
const hash = (value: string) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const digestOf = (payload: string) => createHash("sha256").update(payload).digest("hex");
const exact = (obj: object, fields: readonly string[]) => !!obj && typeof obj === "object" &&
  Object.keys(obj).length === fields.length && fields.every(k => Object.hasOwn(obj, k));

function validate(b: EvidenceBatch) {
  const p = b.proposal;
  if (!exact(b, ["batchId","proposal","resolvedModel","suite","suiteHash","graderHash","manifestHash",
    "tool","toolAccess","windows","caseIds","entries","observedAtMs","expiresAtMs"]) ||
    ![b.batchId,b.suite,b.tool,b.toolAccess].every(id) || !isOperatorProposal(p) ||
    ![b.suiteHash,b.graderHash,b.manifestHash].every(hash) ||
    !Array.isArray(b.caseIds) || !b.caseIds.length || !b.caseIds.every(id) ||
    new Set(b.caseIds).size !== b.caseIds.length ||
    !Number.isSafeInteger(b.observedAtMs) || b.observedAtMs < 0 || !exact(b.expiresAtMs,dimensions) ||
    !dimensions.every(d => Number.isSafeInteger(b.expiresAtMs[d]) && b.expiresAtMs[d] > b.observedAtMs) ||
    !Array.isArray(b.windows) || !Array.isArray(b.entries) || b.entries.length !== p.evidenceIds.length) throw new Error("Invalid evidence batch");

  const declared = new Set<string>();
  for (const w of b.windows) {
    if (!exact(w, ["windowId","startedAtMs","endedAtMs"]) || !id(w.windowId) || declared.has(w.windowId) ||
      !Number.isSafeInteger(w.startedAtMs) || !Number.isSafeInteger(w.endedAtMs) || w.startedAtMs < 0 ||
      w.endedAtMs < w.startedAtMs || w.endedAtMs > b.observedAtMs) throw new Error("Invalid window bounds");
    declared.add(w.windowId);
  }
  const ids = new Set(p.evidenceIds);
  const slots = new Set<string>();
  const windows = new Map<string, string>();
  for (const entry of b.entries) {
    if (!exact(entry, ["trial","result"])) throw new Error("Invalid evidence entry");
    const {trial: t, result: r} = entry;
    if (!isOperatorTrial(t) || !isCaseResult(r) || !ids.delete(t.trialId) ||
      !sameOperatorTarget(t.target,p.target) || t.taskKind !== p.taskKind ||
      t.requestedEffort !== p.effort || (t.reportedEffort !== null && t.reportedEffort !== p.effort) ||
      t.reportedEffort !== b.entries[0]!.trial.reportedEffort ||
      t.suiteVersion !== b.suite || t.resolvedModel !== b.resolvedModel ||
      t.fixtureId !== b.entries[0]!.trial.fixtureId || !b.caseIds.includes(r.caseId) ||
      !declared.has(r.windowId) || r.outcome === "not-attempted" || r.evidenceKind === "historical" ||
      r.evidenceKind !== b.entries[0]!.result.evidenceKind ||
      (t.outcome === "passed") !== (r.outcome === "answered" && r.mandatoryPass === true && r.safety !== "fail") ||
      (windows.has(r.windowId) && windows.get(r.windowId) !== r.windowStatus)) {
      throw new Error("Invalid or mismatched trial evidence");
    }
    windows.set(r.windowId, r.windowStatus);
    const slot = jcs([r.windowId,r.caseId]);
    if (slots.has(slot)) throw new Error("Duplicate result slot");
    slots.add(slot);
  }
  if (windows.size !== declared.size) throw new Error("Unobserved window");
}

function privateDatabase(directory: string) {
  const dir = lstatSync(directory);
  const uid = process.getuid?.();
  if (directory !== realpathSync(directory) || !dir.isDirectory() || dir.uid !== uid ||
    (dir.mode & 0o777) !== 0o700) throw new Error("Expected private evidence directory");
  const path = join(directory,"lab-evidence.sqlite");
  for (const suffix of ["", "-journal", "-wal", "-shm"]) {
    const file = lstatSync(path + suffix, {throwIfNoEntry:false});
    if (file && (!file.isFile() || file.nlink !== 1 || file.uid !== uid || (file.mode & 0o777) !== 0o600)) {
      throw new Error("Unsafe evidence file");
    }
  }
  closeSync(openSync(path,constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW,0o600));
  return new Database(path, {fileMustExist:true});
}

/** Local owner trust boundary. The digest detects corruption and supports independent
 * receipt checks. It cannot authenticate the caller or establish a provider login. */
export class LabEvidenceStore {
  private readonly db: Database.Database;

  constructor(directory: string) {
    const db = privateDatabase(directory);
    try {
      db.transaction(() => {
        const app = db.pragma("application_id", {simple:true});
        if (app !== 0x4c414231) {
          if (app !== 0 || db.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get()) throw new Error("Foreign database");
          db.exec(`
            PRAGMA application_id = 0x4c414231;
            CREATE TABLE batches (id TEXT PRIMARY KEY, digest TEXT NOT NULL, payload TEXT NOT NULL);
            CREATE TABLE trials (id TEXT PRIMARY KEY, batch TEXT NOT NULL REFERENCES batches(id));
            CREATE TABLE acknowledgements (key TEXT PRIMARY KEY);
          `);
        }
      }).immediate();
      this.db = db;
    } catch (err) {
      db.close();
      throw err;
    }
  }

  record(batch: EvidenceBatch): string {
    const payload = jcs(batch);
    const frozen: EvidenceBatch = JSON.parse(payload);
    validate(frozen);
    const digest = digestOf(payload);
    this.db.transaction(() => {
      this.db.prepare("INSERT INTO batches VALUES (?, ?, ?)").run(frozen.batchId, digest, payload);
      const insert = this.db.prepare("INSERT INTO trials VALUES (?, ?)");
      for (const {trial} of frozen.entries) insert.run(trial.trialId, frozen.batchId);
    }).immediate();
    return digest;
  }

  read(batchId: string): {batch: EvidenceBatch; digest: string} | null {
    const row = this.db.prepare("SELECT digest,payload FROM batches WHERE id=?").get(batchId) as
      {digest:string; payload:string} | undefined;
    if (!row) return null;
    // SQLite read failures remain fatal. Only malformed receipt data is isolated.
    try {
      if (digestOf(row.payload) !== row.digest) throw new InvalidReceiptError("Evidence digest mismatch");
      const batch: EvidenceBatch = JSON.parse(row.payload);
      validate(batch);
      if (batch.batchId !== batchId) throw new InvalidReceiptError("Evidence identity mismatch");
      return {batch, digest:row.digest};
    } catch (error) {
      if (error instanceof InvalidReceiptError) throw error;
      throw new InvalidReceiptError("Invalid evidence payload");
    }
  }

  acknowledge(key: string) {
    if (!hash(key)) throw new Error("Invalid reassessment key");
    this.db.prepare("INSERT INTO acknowledgements VALUES (?) ON CONFLICT DO NOTHING").run(key);
  }

  acknowledged() {
    return new Set(this.db.prepare("SELECT key FROM acknowledgements").pluck().all() as string[]);
  }

  close() { this.db.close(); }
}
