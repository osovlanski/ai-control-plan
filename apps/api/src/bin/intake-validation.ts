import { validationReport } from "../provider-lab/intake-validation.js";

if (process.argv.length !== 2) throw new Error("Offline only. This command takes no arguments.");
console.log(validationReport());
