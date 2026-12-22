import { readFileSync } from "node:fs";
import { scoreJudge } from "../provider-lab/judge-score.js";

try {
  if (process.argv.length !== 4) throw new Error();
  console.log(JSON.stringify(scoreJudge(readFileSync(process.argv[2]!, "utf8"), readFileSync(process.argv[3]!, "utf8")), null, 2));
} catch (error) {
  // Only our own fixed reasons are printed: a parser or file error could quote input.
  const known = /^(Invalid (case|row) on line \d+|Empty (input|rows)|A case has no row.*|A goal changed since the run)$/;
  console.error(error instanceof Error && known.test(error.message)
    ? error.message : "Cannot score. Usage: k20-judge-score.ts <cases.jsonl> <rows.jsonl>");
  process.exitCode = 2;
}
