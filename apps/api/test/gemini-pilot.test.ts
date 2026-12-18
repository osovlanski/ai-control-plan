import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jcs } from "@agent-plane/core";
import Database from "better-sqlite3";
import { afterEach, expect, it, vi } from "vitest";
import { runGeminiPilotNext } from "../src/provider-lab/gemini-pilot.js";
import { scheduleFixture } from "./fixtures/lab-schedule.js";
import { vectorFixture } from "./fixtures/operator-vector-choice.js";
import { geminiAnswerDigest } from "../src/provider-lab/gemini-execution.js";
import { LabEvidenceStore } from "../src/provider-lab/evidence-store.js";
import { ingestRehearsal, rehearsalTargetHash, signRehearsal,
  type RehearsalGrade, type RehearsalScope,
} from "../src/provider-lab/signed-rehearsal.js";
import { compareLedger } from "../src/modules/operator-ledger-choice.js";

const day = 86_400_000;
const hour = 3_600_000;
const elapsed = 12_000;
const modelVersion = "gemini-3.6-flash-synthetic";
const answer = "synthetic answer";
function response(id: string, version: string | null = modelVersion) {
  return Response.json({
    ...(version === null ? {} : { modelVersion: version }),
    responseId: id,
    candidates: [{ content: { parts: [{ text: "discarded synthetic thought", thought: true }, { text: answer }] } }],
  });
}
const hashSchedule = (schedule: ReturnType<typeof scheduleFixture>) =>
  createHash("sha256").update(jcs(schedule)).digest("hex");
let directory: string;
let db: Database.Database;
let path: string;

function fixture() {
  directory = mkdtempSync(join(tmpdir(), "gemini-pilot-"));
  path = join(directory, "ledger.sqlite");
  db = new Database(path);
  const schedule = scheduleFixture();
  const grant = {
    mode: "synthetic" as const, approved: true as const,
    scheduleHash: hashSchedule(schedule), expectedModelVersion: modelVersion,
    validFromMs: 0, expiresAtMs: 4 * day,
    project: {
      accountHash: "c".repeat(64), requests: 72, dailyRequests: 36, quotaUnits: 72 * 100,
      billingDisabled: true as const, freeTierVerified: true as const, microUsd: 0 as const,
    },
    campaign: { requests: 72, dailyRequests: 36, quotaUnits: 72 * 100 },
    request: { maxInputUnits: 75, maxOutputTokens: 25, maxQuotaUnits: 100 },
  };
  let sequence = 0;
  const fetch = vi.fn<typeof globalThis.fetch>(async () => response("synthetic-" + ++sequence));
  let now = 0;
  const options = {
    readGrant: vi.fn((): typeof grant | null => grant),
    prepare: vi.fn(() => ({ text: "synthetic input", inputUnitsUpperBound: 75 })),
    now: () => now,
    fetch,
  };
  const run = (at = 0, worker = db) => {
    now = at;
    return runGeminiPilotNext(worker, schedule, options);
  };
  return { schedule, grant, options, run, fetch };
}
afterEach(() => {
  if (db?.open) db.close();
  if (directory) rmSync(directory, { recursive: true, force: true });
});

it("blocks missing eligibility and an unbounded project before opening the ledger", async () => {
  const { options, grant, fetch, run } = fixture();
  options.readGrant.mockReturnValueOnce(null)
    .mockReturnValueOnce({ ...grant, project: { ...grant.project, billingDisabled: false as never } })
    .mockReturnValueOnce({ ...grant, project: { ...grant.project, microUsd: 1 as never } })
    .mockReturnValueOnce({ ...grant, scheduleHash: "f".repeat(64) })
    .mockReturnValueOnce({ ...grant, request: { ...grant.request, maxQuotaUnits: 0 } });
  for (let i = 0; i < 5; i++) await expect(run()).resolves.toMatchObject({ status: "blocked" });
  expect(db.prepare("SELECT name FROM sqlite_master").all()).toEqual([]);
  expect(fetch).not.toHaveBeenCalled();
});

it("commits a zero-dollar quota hold before the HTTP call and rejects a competing worker", async () => {
  const { fetch, grant, run } = fixture();
  grant.project.requests = 24;
  const peer = new Database(path);
  try {
    fetch.mockImplementationOnce(async () => {
      expect(peer.prepare("SELECT microUsd, quotaUnits FROM lab_account_hold_v1").all())
        .toEqual([{ microUsd: 0, quotaUnits: 100 }]);
      await expect(run(0, peer)).resolves.toMatchObject({ status: "in-flight" });
      return response("synthetic-competing-worker");
    });
    await expect(run()).resolves.toMatchObject({ outcome: "answered", pass: 1 });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-3.6-flash:generateContent");
    expect(init?.redirect).toBe("error");
    expect(JSON.parse(String(init?.body)).generationConfig.maxOutputTokens).toBe(25);
    for (let i = 1; i < 24; i++) await run(i * elapsed, i % 2 ? peer : db);
    await expect(run(day + hour, peer)).resolves.toMatchObject({ status: "budget" });
    expect(fetch).toHaveBeenCalledTimes(24);
  } finally {
    peer.close();
  }
});

it("blocks a campaign or project that cannot fund a complete primary window", async () => {
  const { grant, run, fetch } = fixture();
  grant.campaign.quotaUnits = 23 * 100;
  await expect(run()).resolves.toMatchObject({ status: "budget" });
  grant.campaign.quotaUnits = 24 * 100;
  // Use the same immutable policy on a fresh local ledger for the project-cap case.
  db.close();
  db = new Database(join(directory, "limited-project.sqlite"));
  grant.project.requests = 23;
  await expect(run()).resolves.toMatchObject({ status: "budget" });
  expect(fetch).not.toHaveBeenCalled();
});

it("halts before fetch when the input bound or the grant changes after reservation", async () => {
  const { options, grant, run, fetch } = fixture();
  options.prepare.mockReturnValueOnce({ text: "synthetic input", inputUnitsUpperBound: 76 });
  await expect(run()).resolves.toMatchObject({ outcome: "harness-fault" });
  db.close();
  db = new Database(join(directory, "revoked.sqlite"));
  options.readGrant.mockReturnValueOnce(grant).mockReturnValueOnce(null);
  await expect(run()).resolves.toMatchObject({ outcome: "harness-fault" });
  expect(fetch).not.toHaveBeenCalled();
});

it("leaves ambiguous transport outcomes charged after reopening SQLite", async () => {
  const { fetch, run } = fixture();
  fetch.mockRejectedValueOnce(new Error("synthetic connection loss"));
  await expect(run()).resolves.toMatchObject({ slotId: "slot-0-0", outcome: "unknown" });
  db.close();
  db = new Database(path);
  await expect(run(elapsed)).resolves.toMatchObject({ slotId: "slot-0-1", outcome: "answered" });
  expect(db.prepare("SELECT outcome FROM lab_reservation_v1 ORDER BY started").all())
    .toEqual([{ outcome: "unknown" }, { outcome: "answered" }]);
  expect(db.prepare("SELECT SUM(quotaUnits) AS quota FROM lab_account_hold_v1").get()).toEqual({ quota: 200 });
});

it("keeps an interrupted outgoing claim charged across a worker restart", async () => {
  const { fetch, run } = fixture();
  let respond!: (value: Response) => void;
  fetch.mockReturnValueOnce(new Promise<Response>(resolve => {
    respond = resolve;
  }));
  const interrupted = run();
  expect(fetch).toHaveBeenCalledTimes(1);
  db.close();
  db = new Database(path);
  await expect(run(119_999)).resolves.toMatchObject({ status: "in-flight" });
  await expect(run(120_000)).resolves.toMatchObject({ slotId: "slot-0-1", outcome: "answered" });

  respond(response("synthetic-late"));
  await expect(interrupted).rejects.toThrow("database connection is not open");
  expect(db.prepare("SELECT outcome FROM lab_reservation_v1 ORDER BY started").all())
    .toEqual([{ outcome: "unknown" }, { outcome: "answered" }]);
  expect(db.prepare("SELECT COUNT(*) AS holds FROM lab_account_hold_v1").get()).toEqual({ holds: 2 });
});

it("charges recovery as another claim after both primary windows", async () => {
  const { fetch, run } = fixture();
  fetch.mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "25" } }));
  await expect(run()).resolves.toMatchObject({ pass: 1, outcome: "429" });
  await expect(run(24_999)).resolves.toMatchObject({ status: "wait" });
  for (let i = 1; i < 24; i++) await run(25_000 + (i - 1) * elapsed);
  await expect(run(hour)).resolves.toMatchObject({ status: "wait" });
  for (let i = 0; i < 24; i++) await run(day + hour + i * elapsed);
  await expect(run(day + 2 * hour)).resolves.toMatchObject({ slotId: "slot-0-0", pass: 2 });
  expect(fetch).toHaveBeenCalledTimes(49);
  expect(db.prepare("SELECT COUNT(*) AS holds FROM lab_account_hold_v1").get()).toEqual({ holds: 49 });
});

it.each([null, "gemini-other-version"])("keeps the charge but rejects model version %s", async version => {
  const { run, fetch } = fixture();
  fetch.mockResolvedValueOnce(response("synthetic-bad-version", version));
  await expect(run()).resolves.toMatchObject({ outcome: "harness-fault" });
  expect(db.prepare("SELECT COUNT(*) AS n FROM lab_account_hold_v1").get()).toEqual({ n: 1 });
  expect(db.prepare("SELECT COUNT(*) AS n FROM lab_gemini_receipt_v1").get()).toEqual({ n: 0 });
  await expect(run(elapsed)).resolves.toMatchObject({ status: "halted" });
});

it("prevents a restarted worker from rewriting the expected model version", async () => {
  const { run, grant, fetch } = fixture();
  await expect(run()).resolves.toMatchObject({ outcome: "answered" });
  db.close();
  db = new Database(path);
  grant.expectedModelVersion = "gemini-other-version";
  await expect(run(elapsed)).rejects.toThrow("Rehearsal policy changed");
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("rejects a response ID reused for another claim and retains both charges", async () => {
  const { run, fetch } = fixture();
  fetch.mockImplementation(async () => response("synthetic-reused"));
  await expect(run()).resolves.toMatchObject({ outcome: "answered" });
  await expect(run(elapsed)).resolves.toMatchObject({ outcome: "harness-fault" });
  expect(db.prepare("SELECT COUNT(*) AS n FROM lab_account_hold_v1").get()).toEqual({ n: 2 });
  expect(db.prepare("SELECT COUNT(*) AS n FROM lab_gemini_receipt_v1").get()).toEqual({ n: 1 });
});

it("binds the recovery answer and execution version to the signed Shadow evidence", async () => {
  const { schedule, grant, run, fetch } = fixture();
  const { input, policy } = vectorFixture();
  const expiresAtMs = {
    mandatory: 5 * day, safety: 5 * day, quality: 5 * day, availability: 5 * day,
    reliability: 5 * day, latency: 5 * day, quota: 5 * day, cost: 5 * day,
  };
  const scope: RehearsalScope = {
    suite: input.suite.suiteVersion, suiteHash: "d".repeat(64), graderHash: "e".repeat(64),
    target: input.proposals[1]!.target, effort: null, taskKind: "coding", policyRevision: "synthetic",
    tool: "gemini-http", toolAccess: "none", fixtureId: "synthetic", family: "family-0",
    resolvedModel: modelVersion, expiresAtMs,
  };
  schedule.windows = schedule.windows.slice(0, 2);
  schedule.targetHash = rehearsalTargetHash(scope);
  grant.scheduleHash = hashSchedule(schedule);
  const grades: RehearsalGrade[] = [];

  async function capture(at: number) {
    const result = await run(at);
    if (result.status !== "settled" || !result.execution) throw new Error("No synthetic execution receipt");
    const slot = schedule.windows.flat().find(slot => slot.slotId === result.slotId)!;
    if (slot.family === scope.family) {
      grades.push({
        claim: result.claim,
        resolution: { source: "gemini-http", model: modelVersion, answerDigest: geminiAnswerDigest(answer) },
        grade: { mandatoryPass: true, optionalScore: null, failedMandatory: [], safety: "pass" },
      });
    }
    return result.claim;
  }

  fetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
  const primary = await run();
  if (primary.status !== "settled") throw new Error("No primary claim");
  for (let i = 1; i < 24; i++) await capture(i * elapsed);
  for (let i = 0; i < 24; i++) await capture(day + hour + i * elapsed);
  const recovery = await capture(day + 2 * hour);
  const grade = grades.find(item => item.claim === recovery)!;
  expect(recovery).not.toBe(primary.claim);

  const store = new LabEvidenceStore(directory);
  try {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const sign = () => signRehearsal(db, schedule, scope, grades, privateKey);
    const ingest = (signature = sign()) => ingestRehearsal(db, store, schedule, scope, grades, signature, publicKey);
    const resolution = grade.resolution;
    grade.resolution = { source: "gemini-http", model: modelVersion, answerDigest: "f".repeat(64) };
    expect(() => ingest()).toThrow("Unverified synthetic campaign");
    grade.resolution = { source: "simulator", model: modelVersion };
    expect(() => ingest()).toThrow("Unverified synthetic campaign");
    grade.resolution = resolution;
    grade.claim = primary.claim;
    expect(() => ingest()).toThrow("Unverified synthetic campaign");
    grade.claim = recovery;

    const signature = sign();
    db.prepare("UPDATE lab_gemini_receipt_v1 SET answerDigest=? WHERE claim=?").run("f".repeat(64), recovery);
    expect(() => ingest(signature)).toThrow("Unverified synthetic campaign");
    db.prepare("UPDATE lab_gemini_receipt_v1 SET answerDigest=? WHERE claim=?")
      .run(geminiAnswerDigest(answer), recovery);

    const receipt = ingest(signature);
    const { batch } = store.read(receipt.batchId)!;
    expect(batch.resolvedModel).toBe(modelVersion);
    expect(batch.proposal.target.selector).toBe("gemini-3.6-flash");
    expect(batch.proposal.evidenceIds).toContain(recovery);
    expect(batch.proposal.evidenceIds).not.toContain(primary.claim);
    expect(() => ingest(signature)).toThrow(/UNIQUE/);
    const comparison = compareLedger(store, input, {
      pins: [{ ...receipt, tool: scope.tool, toolAccess: scope.toolAccess }],
      riskTier: "standard", mandatoryLowerFloor: { standard: 0.65, approval: 0.95 },
      suiteHash: scope.suiteHash, graderHash: scope.graderHash, manifestHash: schedule.manifestHash,
      caseIds: batch.caseIds, preference: policy,
    });
    expect(comparison.diagnostics[0]?.reason).toBe("display-only");
    expect(comparison.proposed).toBeNull();
  } finally {
    store.close();
  }
});
