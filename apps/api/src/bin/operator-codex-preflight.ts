import { lstatSync, readFileSync } from "node:fs";
import { pilotBlockers } from "../provider-lab/codex-pilot.js";

function read(file: string) {
  const s = lstatSync(file);
  if (!s.isFile() || s.nlink !== 1 || s.size > 16 * 1024 * 1024) throw new Error();
  return JSON.parse(readFileSync(file, "utf8"));
}

// This command cannot launch a client or open a ledger. An offline report
// never confers approval, even when all supplied facts satisfy policy.
try {
  const [policy, probe, ...rest] = process.argv.slice(2);
  if (!policy || !probe || policy === probe || rest.length) throw new Error();
  const blockers = pilotBlockers(read(policy), read(probe), Date.now());
  console.log(JSON.stringify({ mode: "offline-preflight", liveEnabled: false, blockers }));
  if (blockers.length) process.exitCode = 2;
} catch {
  console.error("Expected a sanitized policy and a separate runtime probe.");
  process.exitCode = 1;
}
