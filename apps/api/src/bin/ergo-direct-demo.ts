import { ergoDemo } from "../provider-lab/ergo-direct.js";

console.log(JSON.stringify({ mode: "synthetic", route: "bedrock-direct", samples: ergoDemo() }, null, 2));
