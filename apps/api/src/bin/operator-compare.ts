import { lstatSync, readFileSync } from "node:fs";
import { compareLab, comparisonQueue } from "../provider-lab/paired.js";

try {
  const [file, ...extra] = process.argv.slice(2);
  if (!file || extra.length) throw new Error();
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > 16 * 1024 * 1024) throw new Error();
  const input = JSON.parse(readFileSync(file, "utf8"));
  const result = input.mode === "queue" ? comparisonQueue(input.batch, input.target, input.effort) : compareLab(input);
  console.log(JSON.stringify(result, null, 2));
  if ("comparable" in result && !result.comparable) process.exitCode = 2;
} catch {
  console.error("Expected one valid sanitized paired comparison file.");
  process.exitCode = 1;
}
