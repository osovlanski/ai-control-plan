import { mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { experiment, maxRequests, pacedExperiment } from "../provider-lab/gemini-experiment.js";
import { intakePlan, intakeReport } from "../provider-lab/intake.js";
import { renderReport } from "../provider-lab/report.js";
import { atomicWrite, readRuns, writeRun } from "../provider-lab/results.js";
import { runAutopilot } from "../provider-lab/autopilot.js";
import { runGemini } from "../provider-lab/run-gemini.js";
import { renderOllamaReport, runOllama } from "../provider-lab/run-ollama.js";

const usage = `Usage:
  pnpm provider:lab intake [--plan | RUN.json ...]
  pnpm provider:lab gemini (--live | --mock | --mock-error) --max-requests ${maxRequests} [--version v1|v2] --out DIR
  pnpm provider:lab ollama --live [--model qwen3:4b|qwen3:8b] --digest SHA256 --out DIR
  pnpm provider:lab report [--version v1|v2] --out DIR
  pnpm provider:lab autopilot --config FILE --out DIR [--preview] [--version v2 --service-timeout-seconds N [--interval-seconds N]]`;

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      plan: { type: "boolean" }, digest: { type: "string" }, model: { type: "string" }, config: { type: "string" }, preview: { type: "boolean" },
      "service-timeout-seconds": { type: "string" }, "interval-seconds": { type: "string" },
      live: { type: "boolean" }, mock: { type: "boolean" }, "mock-error": { type: "boolean" },
      out: { type: "string" }, "max-requests": { type: "string" }, help: { type: "boolean" }, version: { type: "string" },
    },
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  const [command] = positionals;
  if (command === "intake") {
    if (Object.keys(values).some(key => key !== "plan") || (values.plan && positionals.length !== 1)) throw new Error(usage);
    if (values.plan) console.log(JSON.stringify(intakePlan(), null, 2));
    else {
      const inputs = positionals.slice(1).map(file => {
        try { return JSON.parse(readFileSync(file, "utf8")) as unknown; }
        catch { throw new Error("Cannot read intake evidence JSON."); }
      });
      console.log(intakeReport(inputs));
    }
    return;
  }
  if (values.plan) throw new Error(usage);
  const retry = command === "autopilot" && values.version === "v2";
  if (!retry && (values["service-timeout-seconds"] !== undefined || values["interval-seconds"] !== undefined)) throw new Error(usage);
  const modes = (["live", "mock", "mock-error"] as const).filter(mode => values[mode]);
  if (command === "ollama" && positionals.length === 1 && values.out && values.digest
    && /^[0-9a-f]{64}$/.test(values.digest) && modes.length === 1 && values.live
    && (values.model === undefined || values.model === "qwen3:4b" || values.model === "qwen3:8b")
    && !values.config && !values.preview && values.version === undefined && values["max-requests"] === undefined) {
    const out = resolve(values.out);
    const run = await runOllama(values.digest, values.model);
    mkdirSync(out, { recursive: true, mode: 0o700 });
    const file = join(out, `ollama-${run.id}.json`);
    atomicWrite(file, JSON.stringify(run, null, 2) + "\n");
    atomicWrite(join(out, `ollama-${run.id}.md`), renderOllamaReport(run));
    console.log(`Saved ${file} and its Markdown report (${run.trials.length} trials).`);
    return;
  }
  if (values.digest !== undefined || values.model !== undefined) throw new Error(usage);
  if (command === "autopilot" && positionals.length === 1 && values.out && values.config
    && modes.length === 0 && (values.version === undefined || retry) && values["max-requests"] === undefined) {
    console.log(await runAutopilot(JSON.parse(readFileSync(resolve(values.config), "utf8")), resolve(values.out), values.preview === true,
      undefined, retry ? {
        serviceTimeoutSeconds: Number(values["service-timeout-seconds"]),
        intervalSeconds: Number(values["interval-seconds"] ?? 20),
      } : undefined));
    return;
  }
  const version = values.version ?? "v1";
  if (values.config || values.preview || positionals.length !== 1 || !values.out || !["v1", "v2"].includes(version)
    || (command === "gemini" ? modes.length !== 1 || values["max-requests"] !== String(maxRequests)
      : command !== "report" || modes.length !== 0 || values["max-requests"] !== undefined)) {
    throw new Error(usage);
  }
  const protocol = version === "v2" ? pacedExperiment : experiment;
  const out = resolve(values.out);
  mkdirSync(out, { recursive: true, mode: 0o700 });
  const runs = readRuns(out, protocol);
  if (command === "gemini") {
    const run = await runGemini(modes[0]!, maxRequests, protocol);
    const file = writeRun(out, run);
    runs.push(run);
    console.log(`Saved ${file} (${run.requests}/${run.requestCap} provider requests).`);
  }
  runs.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  const report = join(out, "report.md");
  atomicWrite(report, renderReport(runs, protocol));
  console.log(`Saved ${report}.`);
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : "Provider lab failed.");
  process.exitCode = 1;
}
