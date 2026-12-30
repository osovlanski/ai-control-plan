/**
 * Backup and restore of the installed agents' stores. Cockpit owns one private SQLite file per agent,
 * `<agentsDir>/<id>/<name>.sqlite`; the nightly plane backup copies them too, so that one command and
 * one timer cover all of it. Stores are found by folder: a new agent needs no change here.
 *
 * A copy is `installed-agent.<id>.<name>.<stamp>.sqlite` with a `.json` manifest, 0600, beside the
 * plane's copies. The stores are only ever opened read-only, except by a restore.
 */
import { chmodSync, existsSync, lstatSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import Database from "better-sqlite3";
import { atomicCopy, atomicWrite, fsyncPath, holdersOf, manifestName, RestoreScriptRefused, sha256File, stamp, stampTime, type BackupDestination } from "./backup.js";

/** id, store name, time. Neither the id nor the store name can hold a dot, so a name reads back one way. */
export const AGENT_COPY_RE = /^installed-agent\.([a-z][a-z0-9-]{0,47})\.([A-Za-z0-9][A-Za-z0-9_-]{0,63})\.(\d{8}T\d{6}Z)\.sqlite$/;

export interface AgentCopyManifest {
  name: string;
  agent: string;
  store: string;
  takenAt: string;
  sha256: string;
  bytes: number;
  integrity: "ok";
  /** SQLite `user_version`: how many of the agent's migrations the copy has. */
  schemaVersion: number;
}
export interface AgentBackupResult {
  copied: AgentCopyManifest[];
  /** A store without a good copy tonight, or one whose copy did not reach the destination. */
  failed: Array<{ agent: string | null; store: string | null; error: string }>;
  /** Links and other things that are not a plain file or folder, by path under `agentsDir`. */
  skipped: string[];
  pruned: string[];
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

function check(path: string): number {
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try {
    const rows = db.pragma("integrity_check") as Array<{ integrity_check: string }>;
    if (rows.length !== 1 || rows[0]!.integrity_check !== "ok") throw new Error(`integrity_check failed: ${rows.slice(0, 3).map((r) => r.integrity_check).join("; ")}`);
    return db.pragma("user_version", { simple: true }) as number;
  } finally { db.close(); }
}

/**
 * The whole store in one step, under one read lock, so a writer cannot leave half a change in it. An agent
 * holds its write lock for moments; past `lockWaitMs` the store counts as locked. The page count is checked
 * because better-sqlite3 reports a locked source as a finished backup of 0 pages.
 */
async function copyOnline(from: string, to: string, lockWaitMs: number): Promise<void> {
  const deadline = Date.now() + lockWaitMs;
  const locked = () => new Error(`the store stayed locked for ${lockWaitMs} ms`);
  const src = new Database(from, { readonly: true, fileMustExist: true, timeout: Math.min(1000, lockWaitMs) });
  try {
    for (;;) {
      const { totalPages } = await src.backup(to, { progress: () => { if (Date.now() > deadline) throw locked(); return 0x7fffffff; } });
      if (totalPages > 0) return;
      if (Date.now() > deadline) throw locked();
      await sleep(50);
    }
  } finally { src.close(); }
}

async function copyStore(o: { path: string; agent: string; store: string; localDir: string; at: Date; lockWaitMs: number }): Promise<AgentCopyManifest> {
  const name = `installed-agent.${o.agent}.${o.store}.${stamp(o.at)}.sqlite`;
  if (!AGENT_COPY_RE.test(name)) throw new Error("the folder or file name is not one an installed agent can have");
  if (statSync(o.path).size === 0) throw new Error("the store is an empty file");
  const path = join(o.localDir, name);
  if (existsSync(path)) throw new Error(`${name} already exists`);
  const tmp = `${path}.tmp-${process.pid}`;
  try {
    await copyOnline(o.path, tmp, o.lockWaitMs);
    chmodSync(tmp, 0o600);
    // One self-contained file, also when the agent uses WAL.
    const copy = new Database(tmp, { fileMustExist: true });
    try { copy.pragma("journal_mode = DELETE"); } finally { copy.close(); }
    const schemaVersion = check(tmp);
    fsyncPath(tmp);
    const manifest: AgentCopyManifest = { name, agent: o.agent, store: o.store, takenAt: o.at.toISOString(), sha256: sha256File(tmp), bytes: statSync(tmp).size, integrity: "ok", schemaVersion };
    renameSync(tmp, path);
    atomicWrite(join(o.localDir, manifestName(name)), JSON.stringify(manifest, null, 2) + "\n");
    return manifest;
  } catch (err) {
    for (const suffix of ["", "-journal", "-wal", "-shm"]) rmSync(tmp + suffix, { force: true });
    throw err;
  }
}

/** Copies every agent's store. Never throws: whatever goes wrong is in `failed`, and the other stores still get their copy. */
export async function backupAgentStores(o: { agentsDir: string; localDir: string; keepDays: number; destination?: BackupDestination; now?: () => Date; lockWaitMs?: number }): Promise<AgentBackupResult> {
  const at = (o.now ?? (() => new Date()))();
  const out: AgentBackupResult = { copied: [], failed: [], skipped: [], pruned: [] };
  let agents: string[] = [];
  try {
    const top = lstatSync(o.agentsDir, { throwIfNoEntry: false });
    if (top && !top.isDirectory()) throw new Error("not a plain folder");
    if (top) agents = readdirSync(o.agentsDir).sort();
  } catch (err) { out.failed.push({ agent: null, store: null, error: message(err) }); }
  for (const agent of agents) {
    let files: string[];
    try {
      const st = lstatSync(join(o.agentsDir, agent));
      if (!st.isDirectory()) { if (st.isSymbolicLink()) out.skipped.push(agent); continue; }
      files = readdirSync(join(o.agentsDir, agent)).filter((n) => n.endsWith(".sqlite")).sort();
    } catch (err) { out.failed.push({ agent, store: null, error: message(err) }); continue; }
    for (const file of files) {
      const store = file.slice(0, -".sqlite".length), path = join(o.agentsDir, agent, file);
      try {
        if (!lstatSync(path).isFile()) { out.skipped.push(`${agent}/${file}`); continue; }
        const manifest = await copyStore({ path, agent, store, localDir: o.localDir, at, lockWaitMs: o.lockWaitMs ?? 30_000 });
        out.copied.push(manifest);
        const local = join(o.localDir, manifest.name);
        try { await o.destination?.put(local, manifestName(local)); }
        catch (err) { throw new Error(`copied locally, but not to ${o.destination!.label}: ${message(err)}`, { cause: err }); }
      } catch (err) { out.failed.push({ agent, store, error: message(err) }); }
    }
  }
  try { out.pruned = pruneAgentCopies(o.localDir, o.keepDays, at); }
  catch (err) { out.failed.push({ agent: null, store: null, error: `old copies were not pruned: ${message(err)}` }); }
  return out;
}

export function listAgentCopies(localDir: string): string[] {
  return existsSync(localDir) ? readdirSync(localDir).filter((n) => AGENT_COPY_RE.test(n)).sort() : [];
}

/**
 * Removes copies taken more than `keepDays` before `at`, and only files named by this module. The newest copy
 * of each store stays whatever its age: a store that has been failing for a week must not lose its last good one.
 */
export function pruneAgentCopies(localDir: string, keepDays: number, at: Date): string[] {
  const cutoff = at.getTime() - keepDays * 86_400_000;
  const names = listAgentCopies(localDir);
  const newest = new Map(names.map((n) => { const m = AGENT_COPY_RE.exec(n)!; return [`${m[1]}.${m[2]}`, n]; }));
  const old = names.filter((n) => { const m = AGENT_COPY_RE.exec(n)!; return stampTime(m[3]!) < cutoff && newest.get(`${m[1]}.${m[2]}`) !== n; });
  for (const n of old) for (const f of [n, manifestName(n)]) rmSync(join(localDir, f), { force: true });
  return old;
}

/** The newest copy of one agent's store. An agent with several stores needs `store`. */
export function latestAgentCopy(names: string[], agent: string, store?: string): string {
  const own = names.flatMap((n) => { const m = AGENT_COPY_RE.exec(n); return m && m[1] === agent && (store === undefined || m[2] === store) ? [{ n, store: m[2]!, at: m[3]! }] : []; });
  const stores = [...new Set(own.map((c) => c.store))];
  if (stores.length === 0) throw new RestoreScriptRefused(`no copy of ${agent}${store ? `/${store}` : ""}`);
  if (stores.length > 1) throw new RestoreScriptRefused(`${agent} has several stores (${stores.join(", ")}): add --store <name>`);
  return own.sort((a, b) => a.at.localeCompare(b.at)).at(-1)!.n;
}

/**
 * Puts one copy back as the agent's store. It does not touch the plane or its restore marker. Order: refuse,
 * verify, write the copy beside the store, move the current file aside, rename the copy into place.
 */
export function restoreAgentStore(o: { agentsDir: string; agent: string; copyPath: string; now?: () => Date; procRoot?: string }): { manifest: AgentCopyManifest; storePath: string; movedAside: string[] } {
  const name = basename(o.copyPath), m = AGENT_COPY_RE.exec(name);
  if (!m) throw new RestoreScriptRefused(`${name} is not a copy of an agent's store`);
  if (m[1] !== o.agent) throw new RestoreScriptRefused(`${name} is a copy of ${m[1]}, not of ${o.agent}`);
  const mPath = join(dirname(o.copyPath), manifestName(name));
  if (!existsSync(mPath)) throw new RestoreScriptRefused(`no manifest ${basename(mPath)} next to the copy`);
  const manifest = JSON.parse(readFileSync(mPath, "utf8")) as AgentCopyManifest;
  if (manifest.name !== name || manifest.sha256 !== sha256File(o.copyPath)) throw new RestoreScriptRefused(`${name} does not match its manifest`);
  check(o.copyPath);

  const dir = join(o.agentsDir, o.agent), storePath = join(dir, `${m[2]}.sqlite`);
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new RestoreScriptRefused(`${dir} is not a folder: install the agent in Cockpit first`);
  const current = lstatSync(storePath, { throwIfNoEntry: false });
  if (current && !current.isFile()) throw new RestoreScriptRefused(`${storePath} is not a plain file`);
  const proc = o.procRoot ?? "/proc";
  if (!existsSync(proc)) throw new RestoreScriptRefused("cannot tell here whether a process holds the store open: this command needs Linux");
  const holders = holdersOf(storePath, proc);
  if (holders.length > 0) throw new RestoreScriptRefused(`process(es) ${holders.join(", ")} hold ${storePath} open: wait for the mission that uses ${o.agent} to end`);

  const incoming = `${storePath}.incoming`;
  rmSync(incoming, { force: true }); // what a restore that was cut off left behind
  atomicCopy(o.copyPath, incoming);
  // The side files go with the file they belong to: an old -journal beside the restored store would be replayed into it.
  const movedAside: string[] = [];
  const aside = `${storePath}.pre-restore-${stamp((o.now ?? (() => new Date()))())}`;
  if (existsSync(aside)) throw new RestoreScriptRefused(`${aside} already exists`);
  for (const suffix of ["", "-journal", "-wal", "-shm"]) {
    if (!existsSync(storePath + suffix)) continue;
    renameSync(storePath + suffix, aside + suffix);
    movedAside.push(aside + suffix);
  }
  renameSync(incoming, storePath);
  fsyncPath(dir);
  return { manifest, storePath, movedAside };
}
