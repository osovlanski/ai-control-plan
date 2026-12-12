/**
 * From the repository root:
 * pnpm --filter @agent-plane/api exec node --import tsx src/bin/operator-model-discovery.ts test/fixtures/operator-model-discovery.json
 *
 * Input is a sanitized fixture and an explicit clock. The report goes to stdout.
 */
import { readFileSync } from "node:fs";
import { jcs } from "@agent-plane/core";
import { discoverOperatorModels } from "../modules/operator-model-discovery.js";

function readFixture(fixture: string): unknown {
  try {
    return JSON.parse(readFileSync(fixture, "utf8"));
  } catch {
    // Reader and parser errors can contain the file path or input text.
    throw new Error("Could not read discovery fixture JSON");
  }
}

try {
  const [fixture, ...extra] = process.argv.slice(2);
  if (!fixture || fixture.startsWith("-") || extra.length > 0) {
    throw new Error("Usage: node --import tsx src/bin/operator-model-discovery.ts <fixture.json>");
  }
  process.stdout.write(`${jcs(discoverOperatorModels(readFixture(fixture)))}\n`);
} catch (error) {
  process.stderr.write(`${(error as Error).message}\n`);
  process.exitCode = 1;
}
