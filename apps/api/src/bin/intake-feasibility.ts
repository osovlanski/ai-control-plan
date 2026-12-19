import { feasibilityReport } from "../provider-lab/intake-feasibility.js";

if (process.argv.length !== 2) throw new Error("Offline only. This command takes no arguments.");
console.log(feasibilityReport());
