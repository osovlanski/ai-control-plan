import { geminiAsyncDemo } from "../src/provider-lab/gemini-async.js";

console.log(JSON.stringify({ mode: "synthetic", requests: 0, samples: geminiAsyncDemo() }, null, 2));
