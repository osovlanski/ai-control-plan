import { comparisonReport } from "../provider-lab/intake-comparison.js";

if (process.argv.length !== 2) throw new Error("Offline only. This command takes no arguments.");
console.log(comparisonReport());
