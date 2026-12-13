import { historicalCoverage, historicalProtocol } from "../provider-lab/gemini-history.js";
import { readRuns } from "../provider-lab/results.js";

try {
  if (process.argv.length !== 3) throw new Error();
  const runs = readRuns(process.argv[2]!, historicalProtocol);
  console.log(JSON.stringify({metric:"task-kind-only", ...historicalCoverage(runs)}, null, 2));
} catch {
  console.error("Expected a readable directory of compatible scheduled Gemini 3.6 Flash runs");
  process.exitCode = 1;
}
