#!/usr/bin/env node
import { readFileSync } from "node:fs";
import console from "node:console";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
const [managerName, managerVersion] = (manifest.packageManager ?? "").split("@");
const nodeRange = manifest.engines?.node;

function fail(message, code = 1) {
  console.error("bootstrap-dev: " + message);
  process.exit(code);
}

function run(command, args, capture = false) {
  return spawnSync(command, args, {
    cwd: root,
    encoding: "utf8",
    stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit",
  });
}

if (managerName !== "pnpm" || !managerVersion) {
  fail('package.json must declare an exact "packageManager": "pnpm@<version>".');
}
if (!/^>=\d+(?:\.\d+)?$/.test(nodeRange ?? "")) {
  fail('expected package.json to declare a simple minimum Node.js version in "engines.node".');
}

const minimumNode = Number(nodeRange.match(/\d+/)?.[0]);
const currentNode = Number(process.versions.node.split(".")[0]);
if (currentNode < minimumNode) {
  fail("Node.js " + process.versions.node + " is unsupported; this repository requires Node.js " + nodeRange + ". Install Node.js " + minimumNode + " or newer, then rerun this command.");
}

const corepackVersion = run("corepack", ["--version"], true);
if (corepackVersion.error || corepackVersion.status !== 0) {
  fail("Corepack is unavailable. Install it with 'npm install --global corepack' or enable the bundled copy with 'corepack enable', then rerun this command. Do not run a global pnpm binary directly.");
}

// Populate Corepack's project-local cache from package.json before invoking it.
const corepackInstall = run("corepack", ["install"]);
if (corepackInstall.status !== 0) {
  fail("Corepack could not install the repository-pinned pnpm@" + managerVersion + ". Check registry/network access and Corepack configuration, then rerun. The project lockfile was not modified.");
}

const selected = run("corepack", [managerName, "--version"], true);
const selectedVersion = selected.stdout?.trim();
if (selected.error || selected.status !== 0 || selectedVersion !== managerVersion) {
  fail("expected pnpm@" + managerVersion + ", but Corepack selected " + (selectedVersion || "an unknown version") + ". Run 'corepack enable', then 'corepack install' from this repository root and verify 'corepack pnpm --version'. If it still selects another version, update Corepack and remove package-manager environment overrides. No dependencies were installed.");
}

if (process.argv.includes("--check")) {
  console.log("bootstrap-dev: Node.js " + process.versions.node + " and pnpm " + selectedVersion + " are ready.");
  process.exit(0);
}

const install = run("corepack", [managerName, "install", "--frozen-lockfile"]);
if (install.status !== 0) {
  fail("the frozen dependency install failed. Review the pnpm output above; no lockfile update was requested.", install.status ?? 1);
}
console.log("bootstrap-dev: installed dependencies with pnpm@" + selectedVersion + ".");
