import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { experiment, maxRequests, pacedExperiment } from "../provider-lab/gemini-experiment.js";
import { assessEvidence, renderReport, windowMs, type LabRun } from "../provider-lab/report.js";
import { runGemini } from "../provider-lab/run-gemini.js";

const usage = `Usage:
  pnpm provider:lab gemini (--live | --mock | --mock-error) --max-requests ${maxRequests} [--version v1|v2] --out DIR
  pnpm provider:lab gemini (--live | --mock | --mock-error) --max-requests ${maxRequests} --version v3 --model MODEL --out DIR [--autopilot]
  pnpm provider:lab report [--version v1|v2|v3] [--model MODEL] --out DIR`;
const runName = /^run-[0-9a-f-]{36}\.json$/;

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      live: { type: "boolean" }, mock: { type: "boolean" }, "mock-error": { type: "boolean" },
      model: { type: "string" }, autopilot: { type: "boolean" },
      out: { type: "string" }, "max-requests": { type: "string" }, help: { type: "boolean" }, version: { type: "string", default: "v1" },
    },
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  const [command] = positionals;
  const modes = (["live", "mock", "mock-error"] as const).filter(mode => values[mode]);
  if (positionals.length !== 1 || !values.out || !["v1", "v2", "v3"].includes(values.version)
    || (values.version === "v3" ? !/^gemini-[a-z0-9][a-z0-9.-]{0,79}$/.test(values.model ?? "") : values.model !== undefined)
    || (values.autopilot && (command !== "gemini" || values.version !== "v3"))
    || (command === "gemini" ? modes.length !== 1 || values["max-requests"] !== String(maxRequests)
      : command !== "report" || modes.length !== 0 || values["max-requests"] !== undefined)) {
    throw new Error(usage);
  }
  const protocol = values.model
    ? { ...pacedExperiment, id: "gemini-task-shadow-v3", model: values.model }
    : values.version === "v2" ? pacedExperiment : experiment;
  const out = resolve(values.out);
  mkdirSync(out, { recursive: true, mode: 0o700 });
  const runs: LabRun[] = [];
  for (const name of readdirSync(out).filter(name => runName.test(name))) {
    const run = JSON.parse(readFileSync(join(out, name), "utf8")) as LabRun;
    if (run.schemaVersion !== 1 || run.experiment?.id !== protocol.id
      || run.experiment.casesDigest !== protocol.casesDigest || run.experiment.model !== protocol.model
      || run.experiment.provider !== protocol.provider) {
      throw new Error(`Incompatible experiment result in ${name}. Use an output directory for one experiment version.`);
    }
    runs.push(run);
  }
  let skipRun = false;
  if (values.autopilot) {
    const { blockers, failedCriteria } = assessEvidence(runs, protocol);
    const slot = Math.floor(Date.now() / windowMs);
    const mode = modes[0]!;
    skipRun = failedCriteria || blockers.length === 0 || runs.some(run =>
      run.mode === mode && Math.floor(Date.parse(run.startedAt) / windowMs) === slot);
    if (!skipRun) {
      const claim = join(out, `.autopilot-${mode}-${slot}`);
      try {
        // Claim the window before calling the provider, even if the process later dies.
        writeFileSync(claim, "", { flag: "wx", mode: 0o600 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        console.log("Autopilot already attempted this UTC window.");
        return;
      }
    }
  }
  if (command === "gemini" && !skipRun) {
    const run = await runGemini(modes[0]!, maxRequests, protocol);
    const file = join(out, `run-${run.id}.json`);
    const pendingRun = `${file}.tmp`;
    writeFileSync(pendingRun, JSON.stringify(run, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    renameSync(pendingRun, file);
    runs.push(run);
    console.log(`Saved ${file} (${run.requests}/${run.requestCap} provider requests).`);
  }
  runs.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  const report = join(out, "report.md");
  const pending = join(out, `.report-${process.pid}.tmp`);
  writeFileSync(pending, renderReport(runs, protocol), { flag: "wx", mode: 0o600 });
  renameSync(pending, report);
  console.log(`Saved ${report}.`);
  if (values.autopilot) {
    const { blockers, failedCriteria } = assessEvidence(runs, protocol);
    if (failedCriteria) console.log("Candidate evaluation ended with failed criteria.");
    else if (!blockers.length) console.log("Candidate recommended for operator review.");
    else console.log(blockers[0]);
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : "Provider lab failed.");
  process.exitCode = 1;
}
