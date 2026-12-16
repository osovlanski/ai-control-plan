/**
 * `pnpm config:check [path/to/<workspace>/config.yaml]`
 *
 * Run it before a restart: it loads the config exactly as the plane does at boot (`loadConfig`, so
 * every resolver and `validate*` check, e.g. `decisions.readOnlyPass.mode: applied` refused) and then
 * the checks `buildServer` applies to a loaded config (`quotaProbeConfigProblems`). It also lists every
 * YAML error, such as a duplicate key (two `decisions:` blocks), not just the first one that stops boot.
 *
 * It opens no database, takes no plane lock, creates and changes nothing (no default config, no
 * directory, no chmod, no credential file), starts no server and makes no network call. A problem
 * prints as its path and reason; a value taken from a secret-looking key (secret, token, key, password,
 * credential) is replaced with [redacted], and a YAML code frame is never printed.
 * Exit 0: no problem. 1: problems. 2: usage error.
 *
 * Not covered, because they need the live host: `hostEnforcementProblems` (reads the provider
 * registry and this host's exit evidence) and the agent user wrapper checks.
 */
import { basename, dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";
import { parseDocument } from "yaml";
import { loadConfig } from "../config.js";
import { quotaProbeConfigProblems } from "../modules/quota-probe.js";

export interface ConfigCheckResult { ok: boolean; path: string; problems: string[]; warnings: string[] }

const firstLine = (m: string): string => (m.split("\n")[0] ?? "").replace(/ at line \d+, column \d+:?$/, "");
const SECRET_KEY = /secret|token|key|password|passwd|credential/i;

function secretValues(node: unknown, out = new Set<string>(), keyIsSecret = false): Set<string> {
  if (typeof node === "string") { if (keyIsSecret && node.length >= 4) out.add(node); }
  else if (Array.isArray(node)) node.forEach((n) => secretValues(n, out, keyIsSecret));
  else if (node && typeof node === "object") for (const [k, v] of Object.entries(node)) secretValues(v, out, keyIsSecret || SECRET_KEY.test(k));
  return out;
}

export function checkConfig(configPath: string): ConfigCheckResult {
  const path = resolve(configPath);
  const result: ConfigCheckResult = { ok: false, path, problems: [], warnings: [] };
  if (basename(path) !== "config.yaml") { result.problems.push(`${path}: the plane reads <home>/<workspace>/config.yaml, so the file must be named config.yaml`); return result; }
  let text: string;
  try { text = readFileSync(path, "utf8"); } catch { result.problems.push(`${path}: cannot read the file`); return result; }

  const doc = parseDocument(text);
  let redact: string[] = [];
  try { redact = [...secretValues(doc.toJS({ maxAliasCount: 100 }))].sort((a, b) => b.length - a.length); } catch { /* a broken document has no values to protect yet */ }
  const clean = (s: string): string => redact.reduce((acc, v) => acc.split(v).join("[redacted]"), s);

  for (const e of doc.errors) result.problems.push(`${path}:${e.linePos?.[0].line ?? "?"}:${e.linePos?.[0].col ?? "?"} ${e.code}: ${clean(firstLine(e.message))}`);
  for (const w of doc.warnings) result.warnings.push(`${path}:${w.linePos?.[0].line ?? "?"} ${w.code}: ${clean(firstLine(w.message))}`);
  if (result.problems.length) return result;

  const workspaceDir = dirname(path);
  const env = { AGENT_PLANE_HOME: dirname(workspaceDir), AGENT_PLANE_WORKSPACE: basename(workspaceDir) } as NodeJS.ProcessEnv;
  try {
    const config = loadConfig(env, { checkOnly: true });
    result.warnings.push(...config.warnings.map(clean));
    result.problems.push(...quotaProbeConfigProblems(config.assistants).map(clean));
  } catch (err) {
    const lines = (err instanceof Error ? err.message : String(err)).split("\n").map((l) => l.replace(/^\s*-\s+/, "").trim()).filter(Boolean);
    // `Invalid config at <path>:` is a header, the lines after it are the problems.
    result.problems.push(...lines.filter((l, i) => !(i === 0 && /^Invalid config at .*:$/.test(l))).map(clean));
  }
  result.ok = result.problems.length === 0;
  return result;
}

export function configCheckMain(argv: string[], env: NodeJS.ProcessEnv, out: (s: string) => void = console.log): number {
  if (argv.includes("--help") || argv.length > 1) { out("usage: pnpm config:check [path/to/<workspace>/config.yaml]\n  default: $AGENT_PLANE_HOME/$AGENT_PLANE_WORKSPACE/config.yaml (~/.agent-plane/personal)"); return argv.includes("--help") ? 0 : 2; }
  let path: string;
  if (argv[0]) path = argv[0];
  else {
    const home = env.AGENT_PLANE_HOME ?? `${env.HOME ?? ""}/.agent-plane`;
    path = `${home}/${env.AGENT_PLANE_WORKSPACE ?? "personal"}/config.yaml`;
  }
  const r = checkConfig(path);
  for (const w of r.warnings) out(`warning: ${w}`);
  if (r.ok) { out(`config ok: ${r.path} (nothing started, no database opened)`); return 0; }
  out(`config REFUSED: ${r.path}`);
  for (const p of r.problems) out(`  - ${p}`);
  out("Do not restart the plane until this is fixed.");
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exit(configCheckMain(process.argv.slice(2), process.env));
