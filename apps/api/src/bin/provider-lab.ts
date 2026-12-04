import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { experiment, maxRequests, pacedExperiment } from "../provider-lab/gemini-experiment.js";
import { renderReport, type LabRun } from "../provider-lab/report.js";
import { renderCodingReport } from "../provider-lab/coding-report.js";
import { runGemini } from "../provider-lab/run-gemini.js";

const usage = `Usage:
  pnpm provider:lab gemini (--live | --mock | --mock-error) --max-requests ${maxRequests} [--version v1|v2] --out DIR
  pnpm provider:lab report [--version v1|v2] --out DIR
  pnpm provider:lab coding-report --evidence FILE`;
const runName = /^run-[0-9a-f-]{36}\.json$/;

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      evidence: { type: "string" },
      live: { type: "boolean" }, mock: { type: "boolean" }, "mock-error": { type: "boolean" },
      out: { type: "string" }, "max-requests": { type: "string" }, help: { type: "boolean" }, version: { type: "string", default: "v1" },
    },
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  const [command] = positionals;
  const modes = (["live", "mock", "mock-error"] as const).filter(mode => values[mode]);
  if (command === "coding-report") {
    if (positionals.length !== 1 || !values.evidence || values.out || modes.length
      || values["max-requests"] !== undefined || values.version !== "v1") throw new Error(usage);
    console.log(renderCodingReport(JSON.parse(readFileSync(values.evidence, "utf8"))));
    return;
  }
  if (values.evidence !== undefined || positionals.length !== 1 || !values.out || !["v1", "v2"].includes(values.version)
    || (command === "gemini" ? modes.length !== 1 || values["max-requests"] !== String(maxRequests)
      : command !== "report" || modes.length !== 0 || values["max-requests"] !== undefined)) {
    throw new Error(usage);
  }
  const protocol = values.version === "v2" ? pacedExperiment : experiment;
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
  if (command === "gemini") {
    const run = await runGemini(modes[0]!, maxRequests, protocol);
    const file = join(out, `run-${run.id}.json`);
    writeFileSync(file, JSON.stringify(run, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    runs.push(run);
    console.log(`Saved ${file} (${run.requests}/${run.requestCap} provider requests).`);
  }
  runs.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  const report = join(out, "report.md");
  const pending = join(out, `.report-${process.pid}.tmp`);
  writeFileSync(pending, renderReport(runs, protocol), { flag: "wx", mode: 0o600 });
  renameSync(pending, report);
  console.log(`Saved ${report}.`);
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : "Provider lab failed.");
  process.exitCode = 1;
}
