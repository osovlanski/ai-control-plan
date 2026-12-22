import { readFileSync } from "node:fs";
import { scoreExternal } from "../provider-lab/intake-external.js";

try {
  if (process.argv.length !== 3) throw new Error();
  console.log(JSON.stringify(scoreExternal(readFileSync(process.argv[2]!, "utf8")), null, 2));
} catch (error) {
  const reason = error instanceof Error && /^Invalid case on line \d+$/.test(error.message)
    ? error.message : "Cannot score input. Expected one nonempty JSONL file path.";
  console.error(reason);
  process.exitCode = 2;
}
