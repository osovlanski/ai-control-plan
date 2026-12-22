/**
 * K20 Stage B judge replay. The default judge is a scripted fake: no network, no key, no spend.
 *
 *   pnpm --filter @agent-plane/api exec tsx src/bin/k20-judge-replay.ts \
 *     --out <report.md> --max-requests N [--judge fake|typesafe|cloudflare-clef|google-decision] [--model ID] [--live] \
 *     [--input-workspace personal] [--allow-partial] [--timeout-ms N] [--revision <sha>] [--corpus <jsonl>] [--rows <jsonl>]
 *
 * `--max-requests` has no default. A live run needs `--judge <vendor> --live
 * --input-workspace personal` and the vendor key (decisions.typesafeApiKeyRef,
 * CLOUDFLARE_API_TOKEN with CLOUDFLARE_ACCOUNT_ID, or GEMINI_API_KEY with --model)
 * in this workspace's environment; anything missing exits 3 (BLOCKED) with the
 * list, sends nothing and writes no report. Exit 2 is bad arguments or a refused cap.
 * See modules/k20-judge-replay.ts.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { loadConfig, workspaceName } from "../config.js";
import { runCli } from "../modules/k20-judge-replay.js";

const defaultCorpus = new URL("../../../../plans/k20-corpus-draft.jsonl", import.meta.url).pathname;
const result = await runCli(
  process.argv.slice(2),
  {
    env: process.env,
    fetch: globalThis.fetch,
    readFile: (path) => readFileSync(path, "utf8"),
    writeFile: (path, text) => writeFileSync(path, text),
    workspace: () => ({ name: workspaceName(process.env), decisions: loadConfig(process.env).decisions }),
    now: Date.now,
  },
  defaultCorpus,
);
process.stdout.write(result.stdout);
process.stderr.write(result.stderr);
process.exitCode = result.code;
