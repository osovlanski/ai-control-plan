import { createHash } from "node:crypto";
import type Database from "better-sqlite3";

export interface GeminiExecutionScope {
  requestedModel: string;
  expectedVersion: string;
}

export interface GeminiExecutionReceipt {
  modelVersion: string;
  responseIdHash: string;
  answerDigest: string;
}

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const sha = /^[a-f0-9]{64}$/;
export const isGeminiVersion = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/.test(value);

export function geminiAnswerDigest(text: string) {
  return sha256(text);
}

/** The pilot grades the visible text of the first candidate, in part order. */
export function readGeminiResponse(value: unknown, expectedVersion: string): GeminiExecutionReceipt | undefined {
  if (typeof value !== "object" || value === null) return;
  const { modelVersion, responseId, candidates } = value as {
    modelVersion?: unknown; responseId?: unknown; candidates?: { content?: { parts?: unknown } }[];
  };
  if (modelVersion !== expectedVersion || typeof responseId !== "string" ||
      !/^[A-Za-z0-9_.:+/=-]{1,256}$/.test(responseId) || !Array.isArray(candidates)) return;
  const parts = candidates[0]?.content?.parts;
  if (!Array.isArray(parts)) return;
  const visible: string[] = [];
  for (const part of parts) {
    if (typeof part !== "object" || part === null || typeof part.text !== "string" ||
        (part.thought !== undefined && typeof part.thought !== "boolean")) return;
    if (part.thought !== true) visible.push(part.text);
  }
  const answer = visible.join("");
  if (!answer.length) return;
  return { modelVersion: expectedVersion, responseIdHash: sha256(responseId), answerDigest: geminiAnswerDigest(answer) };
}

export function initGeminiExecution(db: Database.Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS lab_gemini_scope_v1(
    campaign TEXT PRIMARY KEY, requestedModel TEXT NOT NULL, expectedVersion TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS lab_gemini_receipt_v1(
    claim TEXT PRIMARY KEY, modelVersion TEXT NOT NULL, responseIdHash TEXT UNIQUE NOT NULL, answerDigest TEXT NOT NULL
  )`);
}

export function readGeminiScope(db: Database.Database, campaign: string) {
  return db.prepare("SELECT requestedModel, expectedVersion FROM lab_gemini_scope_v1 WHERE campaign=?")
    .get(campaign) as GeminiExecutionScope | undefined;
}

// Called under the scheduler's reservation transaction, before a request can leave.
export function pinGeminiScope(db: Database.Database, campaign: string, scope?: GeminiExecutionScope) {
  const recorded = readGeminiScope(db, campaign);
  if (recorded) {
    if (scope?.requestedModel !== recorded.requestedModel || scope.expectedVersion !== recorded.expectedVersion) {
      throw new Error("Gemini execution scope changed");
    }
  } else if (scope) {
    if (db.prepare("SELECT 1 FROM lab_reservation_v1 WHERE campaign=?").get(campaign)) {
      throw new Error("Gemini execution scope requires a fresh campaign");
    }
    db.prepare("INSERT INTO lab_gemini_scope_v1 VALUES (?, ?, ?)").run(campaign, scope.requestedModel, scope.expectedVersion);
  }
}

export function validGeminiReceipt(receipt: GeminiExecutionReceipt | undefined, expectedVersion: string) {
  return receipt?.modelVersion === expectedVersion && sha.test(receipt.responseIdHash) && sha.test(receipt.answerDigest);
}

export function recordGeminiReceipt(db: Database.Database, claim: string, receipt: GeminiExecutionReceipt) {
  return db.prepare(`INSERT INTO lab_gemini_receipt_v1 VALUES (?, ?, ?, ?)
    ON CONFLICT(responseIdHash) DO NOTHING`)
    .run(claim, receipt.modelVersion, receipt.responseIdHash, receipt.answerDigest).changes === 1;
}

export function readGeminiReceipts(db: Database.Database, campaign: string) {
  return db.prepare(`SELECT g.claim, g.modelVersion, g.responseIdHash, g.answerDigest
    FROM lab_gemini_receipt_v1 g JOIN lab_reservation_v1 r USING(claim)
    WHERE r.campaign=? ORDER BY g.claim`).all(campaign) as (GeminiExecutionReceipt & { claim: string })[];
}
