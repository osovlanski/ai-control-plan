#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";

const root = resolve(import.meta.dirname, "..");
const triple = ({
  "linux-x64": "x86_64-unknown-linux-musl",
  "linux-arm64": "aarch64-unknown-linux-musl",
  "darwin-arm64": "aarch64-apple-darwin",
  "darwin-x64": "x86_64-apple-darwin",
})[`${process.platform}-${process.arch}`];

let codexPath;
if (triple) {
  try {
    const sdkEntry = realpathSync(resolve(root, "packages/adapters/node_modules/@openai/codex-sdk/dist/index.js"));
    const sdk = createRequire(sdkEntry);
    const cli = createRequire(sdk.resolve("@openai/codex/package.json"));
    codexPath = join(dirname(cli.resolve(`@openai/codex-${process.platform}-${process.arch}/package.json`)), `vendor/${triple}/bin/codex`);
  } catch {
    // Report the missing pinned executable as an unsupported capability below.
  }
}

const scratch = mkdtempSync(join(tmpdir(), "agent-plane-native-codex-"));
let capability;
try {
  if (!codexPath) {
    capability = { capability: "codex_debug_prompt_input", status: "unsupported", reason: "pinned_codex_executable_unavailable" };
  } else {
    const result = spawnSync(codexPath, ["debug", "prompt-input", "agent-plane capability probe"], {
      cwd: scratch,
      env: { PATH: process.env.PATH ?? "", HOME: scratch, CODEX_HOME: scratch },
      encoding: "utf8",
      timeout: 30_000,
    });
    let validMessages = false;
    if (result.status === 0) {
      try {
        const output = JSON.parse(result.stdout);
        validMessages = Array.isArray(output) && output.every((item) => item && typeof item === "object");
      } catch {
        validMessages = false;
      }
    }
    capability = result.error
      ? { capability: "codex_debug_prompt_input", status: "unsupported", reason: "process_could_not_start", detail: result.error.message }
      : result.status !== 0
        ? { capability: "codex_debug_prompt_input", status: "unsupported", reason: "native_probe_exited_nonzero", exitCode: result.status, stderr: result.stderr.trim() }
        : !validMessages
          ? { capability: "codex_debug_prompt_input", status: "unsupported", reason: "native_probe_output_invalid", stderr: result.stderr.trim() }
          : { capability: "codex_debug_prompt_input", status: "supported", executable: codexPath };
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

process.stdout.write(`${JSON.stringify(capability)}\n`);
if (capability.status !== "supported") process.exit(2);

for (const pkg of ["@agent-plane/adapters", "@agent-plane/api"]) {
  const test = spawnSync("pnpm", ["--filter", pkg, "exec", "vitest", "run", "test/native/"], {
    cwd: root, env: process.env, stdio: "inherit",
  });
  if (test.error) {
    process.stderr.write(`Native Codex integration could not start for ${pkg}: ${test.error.message}\n`);
    process.exit(1);
  }
  if (test.status !== 0) process.exit(test.status ?? 1);
}
