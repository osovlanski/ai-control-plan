import { readFileSync } from "node:fs";
import { labVectors, type LabSample } from "../provider-lab/lab-vector.js";

// Offline diagnostics only. No file paths, credentials, adapter or DB.
try {
  const input: { samples: LabSample[]; fixtures: Record<string, string[]> } = JSON.parse(readFileSync(0, "utf8"));
  if (!Array.isArray(input.samples) || !input.samples.length ||
      !input.fixtures || typeof input.fixtures !== "object" || Array.isArray(input.fixtures) ||
      !Object.values(input.fixtures).every(Array.isArray)) throw new Error();
  console.log(JSON.stringify(labVectors(input.samples, new Map(Object.entries(input.fixtures))), null, 2));
} catch {
  console.error("Invalid lab vector input");
  process.exitCode = 1;
}
