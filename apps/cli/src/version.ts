/** `aos version`: which version runs on the plane, since when, and what its automatic update does. The same read and words as the site. */
import { parseArgs } from "node:util";
import { changeText, redactSecrets, updateWords, type InstalledVersion } from "@agent-plane/core";
import { PlaneError, type PlaneClient } from "./client.js";

export interface VersionDeps {
  connect(capability: "tasks.read", options: { api?: string; credential?: string }): PlaneClient;
  out(text: string): void;
  err(text: string): void;
  now?: () => Date;
}

export const USAGE = `usage: aos version [--json] [--api <origin>] [--credential <path>]

Which version of Agentic OS runs on the plane, when it was installed, the newest change in it, and
what the automatic update does next. The number is how many merges main had, so each merge adds one.
Times are this machine's own.

Route: GET /api/version (tasks.read).

Options:
  --json                       print the served read
  --api <origin>               plane origin on loopback (default: workspace config, or AOS_API_URL)
  --credential <path>          bearer credential file (default: the workspace's, or AOS_CREDENTIAL_FILE)

Exit codes: 0 ok, whatever the update does, 1 failure, 2 usage.`;

const two = (n: number) => String(n).padStart(2, "0");
const clock = (iso: string) => { const d = new Date(iso); return `${two(d.getHours())}:${two(d.getMinutes())}`; };
/** "2026-12-31 10:41", in this machine's zone. */
export const localTime = (iso: string) => { const d = new Date(iso); return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${clock(iso)}`; };

export const versionName = (v: InstalledVersion) => v.number === null ? v.commit ? `commit ${v.commit.slice(0, 7)}` : "unknown" : String(v.number);
/** "version 697, installed 2026-12-31 10:41" */
export const versionLine = (v: InstalledVersion) => `version ${versionName(v)}${v.installedAt ? `, ${v.timeFrom === "build" ? "built" : "installed"} ${localTime(v.installedAt)}` : ""}`;

/** Null from a plane that is older than this read (2.80). Any other failure is the caller's. */
export async function readVersion(client: PlaneClient, signal?: AbortSignal): Promise<InstalledVersion | null> {
  try { return await client.request<InstalledVersion>("GET", "/api/version", { signal }); } catch (e) {
    if (e instanceof PlaneError && e.status === 404) return null;
    throw e;
  }
}

export function versionText(v: InstalledVersion, now: number): string {
  const row = (name: string, value: string) => `${name.padEnd(11)}${value}`;
  const u = v.updates, words = updateWords(v, now, localTime, clock);
  return [
    `Agentic OS ${versionName(v)}${v.number !== null && v.commit ? ` (${v.commit.slice(0, 7)})` : ""}`,
    ...(v.installedAt ? [row(v.timeFrom === "build" ? "Built" : "Installed", localTime(v.installedAt))] : []),
    ...(v.newest ? [row("Newest", changeText(v.newest))] : []),
    row("Updates", words ? `${words.title}. ${words.text}` : "No automatic update is set up here."),
    ...(u?.changes ?? []).map((c) => row("", changeText(c))),
    ...(u?.more ? [row("", `and ${u.more} more`)] : []),
    ...(u?.checkedAt ? [row("Checked", localTime(u.checkedAt))] : []),
  ].join("\n");
}

export async function runVersion(argv: string[], deps: VersionDeps): Promise<number> {
  let values: { json?: boolean; api?: string; credential?: string; help?: boolean };
  try {
    const parsed = parseArgs({ args: argv, allowPositionals: true, strict: true, options: { json: { type: "boolean" }, api: { type: "string" }, credential: { type: "string" }, help: { type: "boolean", short: "h" } } });
    if (parsed.positionals.length) { deps.err(`aos version takes no argument\n\n${USAGE}`); return 2; }
    values = parsed.values;
  } catch (e) { deps.err(`${e instanceof Error ? e.message : String(e)}\n\n${USAGE}`); return 2; }
  if (values.help) { deps.out(USAGE); return 0; }
  try {
    const version = await readVersion(deps.connect("tasks.read", { api: values.api, credential: values.credential }));
    if (!version) { deps.err("aos version: this plane is older than the version read (API 2.80). Update it first."); return 1; }
    deps.out(redactSecrets(values.json ? JSON.stringify(version, null, 2) : versionText(version, (deps.now ?? (() => new Date()))().getTime())));
    return 0;
  } catch (e) {
    deps.err(redactSecrets(`aos version: ${e instanceof Error ? e.message : String(e)}`));
    return 1;
  }
}
