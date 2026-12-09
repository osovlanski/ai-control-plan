#!/usr/bin/env node
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

export const STATUSES = ["PASS", "FAIL", "BLOCKED", "SKIPPED", "NOT RUN"];
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const SUITES = [
  {
    id: "gateway-browser",
    kind: "browser",
    package: "@agent-plane/gateway-poc",
    files: ["test/browser.e2e.ts"],
    journeys: [],
    tests: ["real Chromium with fake OIDC and temporary Plane/repository fixtures proves login, split-origin session cookies, CSRF, mission creation/deep link, credentialed SSE, scoped denial and sign-out"],
  },
  {
    id: "gateway-workflow",
    package: "@agent-plane/gateway-poc",
    files: ["test/gateway.test.ts"],
    journeys: ["create-mission", "preview-route", "execute-reconnect", "respond-approval"],
    tests: ["owner-authenticates, creates and starts a task, approves explicitly, reconnects to the same run, rejects unauthenticated access, and supports CLI-style readback"],
  },
  {
    id: "result-verification",
    package: "@agent-plane/api",
    files: ["test/task-outcome.test.ts"],
    journeys: ["inspect-result-verification"],
    tests: ["verification evidence: current, stale, superseded, or unrecorded"],
  },
  {
    id: "interrupted-recovery",
    package: "@agent-plane/api",
    files: ["test/restart-after-crash.test.ts"],
    journeys: ["recover-interrupted-execution"],
    tests: ["restart a resume-offered session on the same assistant and profile; refuse invalid or duplicate restarts"],
  },
  {
    id: "needs-you-notification",
    package: "@agent-plane/notifier",
    files: ["test/notifier.test.ts"],
    journeys: ["receive-needs-you-notification"],
    tests: ["fake Plane and fake sink prove one approval notification, dedupe, re-entry and retry behavior"],
  },
  {
    id: "provider-cost-failures",
    package: "@agent-plane/api",
    files: ["test/provider-lab-status.test.ts", "test/provider-lab-report.test.ts", "test/usage-run-link.test.ts"],
    journeys: ["inspect-provider-cost-failures"],
    tests: ["bounded Provider Lab status and decision consistency; replicated report criteria; usage-to-run attribution and cost reconciliation"],
  },
];

export const JOURNEYS = [
  { id: "create-mission", title: "Create a mission", measurable: "One authenticated owner request creates exactly one task; the returned ID is readable from the CLI.", suite: "gateway-workflow" },
  { id: "preview-route", title: "Preview and select routing", measurable: "Route preview succeeds with the dedicated route grant; the recorded route is visible before start.", suite: "gateway-workflow" },
  { id: "execute-reconnect", title: "Execute and reconnect", measurable: "A dropped event stream reconnects to the same task and run; no second start is issued.", suite: "gateway-workflow" },
  { id: "respond-approval", title: "Respond to an approval", measurable: "Approval is explicit and reflected once in task state; the task does not cross the boundary before approval.", suite: "gateway-workflow" },
  { id: "inspect-result-verification", title: "Inspect result and verification", measurable: "Result readback includes the stored verdict and reports current, stale, superseded, or unrecorded verification accurately.", suite: "result-verification" },
  { id: "recover-interrupted-execution", title: "Recover interrupted execution", measurable: "Only a crash-recovery-offered session can be restarted, once, on the same assistant and profile digest.", suite: "interrupted-recovery" },
  { id: "receive-needs-you-notification", title: "Receive a needs-you notification", measurable: "A fake sink receives one approval notification; repeated polls/restart do not duplicate it, and task text is omitted.", suite: "needs-you-notification" },
  { id: "inspect-provider-cost-failures", title: "Inspect provider cost and failures", measurable: "Provider status/failure summaries remain bounded and usage is attributed and reconciled to the correct run.", suite: "provider-cost-failures" },
];

const evidence = (kind, reference) => ({ kind, reference });
const pr = (number) => evidence("merged-pr", `https://github.com/osovlanski/ai-control-plan/pull/${number}`);
const readiness = "docs/autopilot/personal-daily-driver-v1-readiness.md";
const gateway = "docs/security/public-web-gateway-readiness.md";
const blocker = (id, status, detail, reference) => ({ id, status, detail, evidence: [evidence("repository-record", reference)] });

const makeReleaseBlockers = () => [
  blocker("production-isolation", "FAIL", "Verify effective agent egress and narrow sudo after the rollback deadline.", readiness),
  blocker("production-recoverability", "FAIL", "Verify a post-G15 encrypted off-host backup, restore, reconciliation and fencing.", readiness),
  blocker("host-lifecycle", "BLOCKED", "Verify deployed #408 and live scope termination, exit evidence, recovery and safe refusal. Keep G1 multi-item scope gated.", readiness),
  blocker("acceptance-capacity", "BLOCKED", "The G15 test command ran in 44m09s with about 51 seconds to deadline. Collect comparable stock full-gate timings and resource margins under representative load.", "docs/autopilot/g15-acceptance-capacity.md"),
  blocker("operator-attention", "BLOCKED", "Record the manual inbox/report operating decision or approved notifier activation with external delivery, restart dedupe and retry evidence. Web links require origin approval.", "docs/autopilot/notifier.md"),
  blocker("public-read-only-host", "BLOCKED", "Complete disposable-host acceptance including service identities, socket access withdrawal, TCP denial, ingress/IdP, rollback and bounded load.", gateway),
  blocker("public-write-and-sse", "BLOCKED", "Keep writes and SSE held until scope is approved and each route and stream passes independent acceptance.", gateway),
  blocker("deployment-security", "NOT RUN", "Review intended HTTPS deployment, desktop and phone, domain and plan eligibility, spend, credential rotation, monitoring and emergency disable.", gateway),
  blocker("trial-authorization", "NOT RUN", "Record explicit owner authorization for the full public Daily Driver canary after preflight. Read-only approval applies only to the read-only scope.", "docs/adr/public-web-daily-driver-v1.md#seven-day-acceptance-plan"),
];

const makeDay = (day, exercise, thresholds) => ({ day, date: null, exercise, status: "NOT RUN", observed: {}, evidence: [], notes: "" , thresholds });
export function makeReport({ generatedAt = new Date().toISOString(), releaseSha = null } = {}) {
  return {
    schemaVersion: 2,
    generatedAt,
    releaseSha,
    evidenceClasses: {
      implementation: {
        status: "PASS",
        note: "Merged Public Gateway Phase 2C.1b scope: projected mission reads and public session operations. Mission creation, routing writes, starts, approvals, event history and SSE remain held.",
        evidence: [pr(400), pr(401), pr(403), pr(413)],
      },
      synthetic: {
        status: "NOT RUN",
        suites: [],
        note: "This invocation runs the legacy Gateway prototype and existing fake integration suites. The recorded fixtures below are independent of the invocation status.",
        recorded: [
          { id: "public-read-only", status: "PASS", note: "Six Chromium cases with fake OIDC, split HTTPS origins, temporary SQLite and both Unix sockets.", evidence: [pr(403), pr(413)] },
          { id: "g1-g3", status: "PASS", note: "Isolated window accounting and six-state crash drills. Stage 4 rows remain TEST ONLY.", evidence: [pr(407), pr(408)] },
          { id: "notifier-local", status: "PASS", note: "Local loopback and systemd unit verification. Production activation and external delivery are pending.", evidence: [pr(411)] },
        ],
      },
      disposableHost: {
        status: "BLOCKED",
        note: "Public read-only rehearsal awaits the shared Linux host handoff and passing receipts on a pinned revision.",
        evidence: [evidence("repository-record", gateway), pr(413)],
      },
      operational: {
        status: "FAIL",
        g15: "PASS",
        g17: "PASS",
        g18: "PASS",
        note: "December 9 baseline. The full-gate G15 run published a draft without a recorded intervening write; the request log lacks caller identity. Production readiness failed the host isolation and backup freshness checks.",
        evidence: [pr(402), pr(404), pr(405), pr(406), pr(409), pr(410), evidence("repository-record", "docs/autopilot/stage4-proof-matrix.md")],
      },
    },
    journeys: JOURNEYS.map((j) => ({ ...j, status: "NOT RUN", evidence: [] })),
    suites: [],
    ownerApprovedExclusions: [],
    trial: {
      scope: "public-daily-driver-v1",
      canaryApproval: null,
      status: "NOT RUN",
      startDate: null,
      endDate: null,
      ownerGoNoGo: "NOT RUN",
      days: [
        makeDay(1, "Access and read-only", { reads: 10, unauthorizedAccepted: 0, expiredSessionRequestsAccepted: 0, http5xx: 0, publicPlaneReachable: false, phoneHorizontalOverflow: false }),
        makeDay(2, "Real task intake", { tasksCreated: 2, runsStarted: 2, duplicateRuns: 0, cliRoutePreviewsMatched: 2, cliReadbacksMatched: 2, hiddenRetries: 0, unapprovedWrites: 0 }),
        makeDay(3, "Approval", { approvalTasks: 2, approved: 1, denied: 1, duplicateDecisions: 0, decisionsMatchedInUiAndCli: 2, auditOperationAndResultRecorded: true, deniedRunsPastBoundary: 0, secretLeaks: 0 }),
        makeDay(4, "Mobile and reconnect", { sameTaskRunAfterReconnect: true, duplicateRuns: 0, stateReconciledSeconds: 30, explicitApproval: true }),
        makeDay(5, "Recovery and limits", { revokedSessionRequestsAccepted: 0, expiredSessionRequestsAccepted: 0, streamCloseSeconds: 2, rateLimitStatus: [429, 503], ingressDisableSeconds: 120 }),
        makeDay(6, "Reliability and budget", { ordinaryTasks: 5, observedAvailabilityPercent: 99, lostTasks: 0, lostApprovals: 0, unboundedGrowth: false, withinApprovedMonthlyCap: true }),
        makeDay(7, "Review and continue decision", { realTasksTotal: 10, cliParityPercent: 100, approvalAccountingPercent: 100, duplicateRuns: 0, unauthorizedSuccesses: 0, secretLeaks: 0, ownerGoNoGo: "NOT RUN" }),
      ],
    },
    releaseBlockers: makeReleaseBlockers(),
  };
}

export function validateReport(report) {
  const errors = [];
  const add = (path, message) => errors.push(`${path}: ${message}`);
  if (!report || typeof report !== "object" || Array.isArray(report)) return ["$: expected an object"];
  if (report.schemaVersion !== 2) add("schemaVersion", "must equal 2");
  if (typeof report.generatedAt !== "string" || Number.isNaN(Date.parse(report.generatedAt))) add("generatedAt", "must be an ISO timestamp");
  if (report.releaseSha !== null && (typeof report.releaseSha !== "string" || !/^[0-9a-f]{7,40}$/i.test(report.releaseSha))) add("releaseSha", "must be null or a 7–40 character git SHA");
  const checkStatus = (value, path) => { if (!STATUSES.includes(value)) add(path, `must be one of ${STATUSES.join(", ")}`); };
  const hasText = (value) => typeof value === "string" && value.trim().length > 0;
  const checkReferences = (entries, path) => {
    if (!Array.isArray(entries) || !entries.length || entries.some((entry) => !hasText(entry?.kind) || !hasText(entry?.reference))) {
      add(path, "must include evidence with a kind and reference");
    }
  };
  const checkRecord = (record, path) => {
    checkStatus(record?.status, `${path}.status`);
    if (!hasText(record?.note)) add(`${path}.note`, "must describe the scope and result");
    checkReferences(record?.evidence, `${path}.evidence`);
  };
  const classes = report.evidenceClasses;
  for (const key of ["implementation", "disposableHost", "operational"]) checkRecord(classes?.[key], `evidenceClasses.${key}`);
  for (const key of ["g15", "g17", "g18"]) checkStatus(classes?.operational?.[key], `evidenceClasses.operational.${key}`);
  checkStatus(classes?.synthetic?.status, "evidenceClasses.synthetic.status");
  if (!Array.isArray(classes?.synthetic?.recorded)) add("evidenceClasses.synthetic.recorded", "must be an array");
  else classes.synthetic.recorded.forEach((record, i) => {
    if (!hasText(record?.id)) add(`evidenceClasses.synthetic.recorded[${i}].id`, "must identify the fixture");
    checkRecord(record, `evidenceClasses.synthetic.recorded[${i}]`);
  });
  const checkOwnerDecision = (decision, path) => {
    for (const key of ["scope", "reason", "approvedBy", "reference"]) {
      if (!hasText(decision?.[key])) add(`${path}.${key}`, "must be nonempty");
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(decision?.approvedOn ?? "")) add(`${path}.approvedOn`, "must be a date (YYYY-MM-DD)");
  };
  if (!Array.isArray(report.ownerApprovedExclusions)) add("ownerApprovedExclusions", "must be an array");
  else report.ownerApprovedExclusions.forEach((decision, i) => {
    checkOwnerDecision(decision, `ownerApprovedExclusions[${i}]`);
    if (!hasText(decision?.id)) add(`ownerApprovedExclusions[${i}].id`, "must identify the excluded gate or capability");
  });
  if (!Array.isArray(report.journeys)) add("journeys", "must be an array");
  else {
    const ids = report.journeys.map((j) => j?.id);
    for (const journey of JOURNEYS) if (!ids.includes(journey.id)) add("journeys", `missing ${journey.id}`);
    report.journeys.forEach((journey, i) => {
      checkStatus(journey?.status, `journeys[${i}].status`);
      if (!Array.isArray(journey?.evidence)) add(`journeys[${i}].evidence`, "must be an array");
    });
  }
  if (!Array.isArray(report.suites)) add("suites", "must be an array");
  else report.suites.forEach((suite, i) => checkStatus(suite?.status, `suites[${i}].status`));
  const trial = report.trial;
  checkStatus(trial?.status, "trial.status");
  checkStatus(trial?.ownerGoNoGo, "trial.ownerGoNoGo");
  if (trial?.scope !== "public-daily-driver-v1") add("trial.scope", "must equal public-daily-driver-v1");
  if (trial?.canaryApproval !== null || trial?.startDate) {
    checkOwnerDecision(trial?.canaryApproval, "trial.canaryApproval");
    if (trial?.canaryApproval?.scope !== trial?.scope) add("trial.canaryApproval.scope", "must authorize the full trial scope");
  }
  if (!Array.isArray(trial?.days) || trial.days.length !== 7) add("trial.days", "must contain exactly seven day records");
  else trial.days.forEach((day, i) => {
    if (day?.day !== i + 1) add(`trial.days[${i}].day`, `must equal ${i + 1}`);
    checkStatus(day?.status, `trial.days[${i}].status`);
    if (!Array.isArray(day?.evidence)) add(`trial.days[${i}].evidence`, "must be an array");
    if (day?.status === "PASS") {
      if (!day.date || !Object.keys(day.observed ?? {}).length) add(`trial.days[${i}]`, "PASS requires a date and observations");
      checkReferences(day.evidence, `trial.days[${i}].evidence`);
    }
  });
  if (!Array.isArray(report.releaseBlockers)) add("releaseBlockers", "must be an array");
  else {
    for (const { id } of makeReleaseBlockers()) {
      if (report.releaseBlockers.filter((gate) => gate?.id === id).length !== 1) {
        add("releaseBlockers", `must include exactly one ${id} gate`);
      }
    }
    report.releaseBlockers.forEach((gate, i) => {
      checkStatus(gate?.status, `releaseBlockers[${i}].status`);
      checkReferences(gate?.evidence, `releaseBlockers[${i}].evidence`);
    });
  }
  if (trial?.ownerGoNoGo === "PASS") {
    if (trial.status !== "PASS") add("trial.ownerGoNoGo", "go requires a passing full trial");
    if (classes?.operational?.status !== "PASS" || classes?.disposableHost?.status !== "PASS" ||
        !Array.isArray(report.releaseBlockers) || report.releaseBlockers.some((gate) => gate?.status !== "PASS")) {
      add("trial.ownerGoNoGo", "go requires passing host and operational readiness and cleared release blockers");
    }
  }
  if (trial?.status === "PASS" || trial?.ownerGoNoGo === "PASS") {
    if (!trial.startDate || !trial.endDate || !report.releaseSha || !trial.canaryApproval) {
      add("trial", "PASS requires dates, a release SHA and full canary approval");
    }
    if (!Array.isArray(trial.days) || trial.days.length !== 7 || trial.days.some((day) => day?.status !== "PASS")) {
      add("trial.days", "all seven days must pass for full trial acceptance");
    }
  }
  return errors;
}

function runChild(args, cwd, { browserEnvironment = false } = {}) {
  return new Promise((resolveResult) => {
    const startedAt = new Date().toISOString();
    const started = Date.now();
    const child = spawn("corepack", args, { cwd, stdio: ["ignore", "pipe", "pipe"], shell: false });
    let output = "";
    const append = (chunk) => { output = `${output}${chunk}`.slice(-12_000); };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    child.once("error", (error) => resolveResult({ status: "BLOCKED", startedAt, completedAt: new Date().toISOString(), durationMs: Date.now() - started, exitCode: null, reason: `could not start corepack: ${error.code ?? error.message}` }));
    child.once("close", (code, signal) => {
      const browserMissing = browserEnvironment && /Executable doesn't exist|browserType\.launch:.*executable|Please run the following command to download new browsers|playwright install/i.test(output);
      const status = code === 0 ? "PASS" : browserMissing ? "BLOCKED" : "FAIL";
      resolveResult({ status, startedAt, completedAt: new Date().toISOString(), durationMs: Date.now() - started, exitCode: code, ...(signal ? { signal } : {}), ...(browserMissing ? { reason: "Playwright Chromium is not installed or could not be launched in this environment; run `corepack pnpm exec playwright install chromium` and retry." } : {}) });
    });
  });
}

export async function runSynthetic({ log = (line) => process.stderr.write(`${line}\n`) } = {}) {
  const report = makeReport();
  report.suites = [];
  for (const suite of SUITES) {
    const args = suite.kind === "browser"
      ? ["pnpm", "--filter", suite.package, "test:browser"]
      : ["pnpm", "--filter", suite.package, "exec", "vitest", "run", ...suite.files];
    log(`Running synthetic suite: ${suite.id}`);
    const result = await runChild(args, ROOT, { browserEnvironment: suite.kind === "browser" });
    report.suites.push({ id: suite.id, status: result.status, command: `corepack ${args.join(" ")}`, files: suite.files, journeys: suite.journeys, tests: suite.tests, ...result });
  }
  const syntheticStatus = report.suites.some((s) => s.status === "FAIL") ? "FAIL" : report.suites.some((s) => s.status === "BLOCKED") ? "BLOCKED" : "PASS";
  report.evidenceClasses.synthetic.status = syntheticStatus;
  report.evidenceClasses.synthetic.suites = report.suites.map(({ id, status }) => ({ id, status }));
  for (const journey of report.journeys) {
    const suite = report.suites.find((s) => s.id === JOURNEYS.find((j) => j.id === journey.id)?.suite);
    journey.status = suite?.status ?? "NOT RUN";
    journey.evidence = suite ? [{ kind: "synthetic-test", suiteId: suite.id, files: suite.files, testDescription: suite.tests.join("; ") }] : [];
  }
  return report;
}

async function main(argv) {
  const args = [...argv];
  let output;
  let validationFile;
  while (args.length) {
    const arg = args.shift();
    if (arg === "--output") output = args.shift();
    else if (arg === "--validate") validationFile = args.shift();
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (validationFile) {
    const report = JSON.parse(await readFile(resolve(validationFile), "utf8"));
    const errors = validateReport(report);
    process.stdout.write(`${JSON.stringify({ valid: errors.length === 0, errors }, null, 2)}\n`);
    process.exitCode = errors.length === 0 ? 0 : 1;
    return;
  }
  const report = await runSynthetic();
  report.suites.push({ id: "real-provider-cloud-and-live-host", status: "SKIPPED", reason: "The deterministic harness never makes real provider calls, changes cloud/OCI state, or deploys public ingress." });
  const errors = validateReport(report);
  if (errors.length) throw new Error(`generated report is invalid: ${errors.join("; ")}`);
  const json = `${JSON.stringify(report, null, 2)}\n`;
  if (output) {
    const target = resolve(output);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, json, { mode: 0o600 });
  }
  process.stdout.write(json);
  if (report.evidenceClasses.synthetic.status === "FAIL") process.exitCode = 1;
  else if (report.evidenceClasses.synthetic.status === "BLOCKED") process.exitCode = 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  });
}
