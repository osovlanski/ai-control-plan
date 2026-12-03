import { readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Experiment } from "./gemini-experiment.js";
import type { LabRun } from "./report.js";

const runName = /^run-[0-9a-f-]{36}\.json$/;

export function readRuns(out: string, protocol: Experiment): LabRun[] {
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
  return runs.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
}

export function writeRun(out: string, run: LabRun) {
  const file = join(out, `run-${run.id}.json`);
  const pending = `${file}.tmp`;
  writeFileSync(pending, JSON.stringify(run, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  renameSync(pending, file);
  return file;
}

export function atomicWrite(file: string, contents: string) {
  const pending = `${file}.${process.pid}.tmp`;
  writeFileSync(pending, contents, { mode: 0o600 });
  renameSync(pending, file);
}
