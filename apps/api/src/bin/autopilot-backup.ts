/**
 * P0-7b (docs/agentic-os-auto-copilot-plan.md §C.5, D-11): back up and restore the plane database.
 *
 *   pnpm --filter @agent-plane/api backup
 *       Online backup of the running plane's database into `autopilot.backup.localDir`
 *       (default `<workspace>/backups`), integrity-checked, with a sha256 manifest; prunes local
 *       copies older than `keepDays` (7) and copies the new one to `destination` if set.
 *   pnpm --filter @agent-plane/api backup -- list [--dest dir:/path]
 *   pnpm --filter @agent-plane/api backup -- restore --from <backup.db | latest> [--dest dir:/path]
 *       The plane must be stopped (a process holding the database refuses it). Writes the
 *       `restored_at.json` marker first, moves the current database aside (never deletes it) and
 *       puts the backup in place. The next boot stops the autopilot, treats the open window as
 *       exhausted and reconciles; a start then needs the report read back with `autopilot.operate`.
 *
 * Installed agents (Cockpit keeps one SQLite store per agent, `~/.cockpit/installed-agents/<id>/*.sqlite`):
 *   the same `backup` also copies every store there, beside the plane's copies, with the same `keepDays`
 *   and `destination`. A store that cannot be copied is named under `agents.failed` and on stderr, and
 *   never fails the command: `setup/aos-backup` must still reach the off-host step.
 *   pnpm --filter @agent-plane/api backup -- restore-agent --agent <id> --from <copy.sqlite | latest> [--store <name>] [--dest dir:/path]
 *       Puts one agent's store back. No process may hold it open; the plane keeps running, and its
 *       restore marker is not written. The current file is moved aside, never deleted.
 *   `--agents-dir <dir>` overrides the folder.
 *
 * `--db <path>` and `--dir <workspace dir>` override the configured ones (drills, tests).
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../config.js";
import { AGENT_COPY_RE, backupAgentStores, latestAgentCopy, listAgentCopies, restoreAgentStore } from "../modules/agent-store-backup.js";
import { listLocal, parseDestination, restoreBackup, takeBackup } from "../modules/backup.js";

const args = process.argv.slice(2).filter((a) => a !== "--");
const flag = (name: string): string | undefined => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const command = args[0] && !args[0].startsWith("--") ? args[0] : "backup";

const config = loadConfig();
const dir = flag("--dir") ?? config.dir;
const dbPath = flag("--db") ?? (flag("--dir") ? join(dir, "agent-plane.db") : config.dbPath);
const settings = config.autopilot.backup ?? { keepDays: 7 };
const localDir = flag("--local-dir") ?? settings.localDir ?? join(dir, "backups");
const destSpec = flag("--dest") ?? settings.destination;
const destination = destSpec ? parseDestination(destSpec) : undefined;
// Cockpit fixes this path (its server.ts), so there is nothing to configure.
const agentsDir = flag("--agents-dir") ?? join(homedir(), ".cockpit", "installed-agents");
const agentDestination = destSpec ? parseDestination(destSpec, AGENT_COPY_RE) : undefined;
const out = (o: unknown) => process.stdout.write(JSON.stringify(o, null, 2) + "\n");

try {
  if (command === "backup") {
    const r = await takeBackup({ dbPath, localDir, keepDays: settings.keepDays, ...(destination ? { destination } : {}) });
    // The plane's copy is safe before an agent's store is opened, and nothing below throws.
    const agents = await backupAgentStores({ agentsDir, localDir, keepDays: settings.keepDays, ...(agentDestination ? { destination: agentDestination } : {}) });
    // "<3>" marks the line as an error for the journal: `journalctl --user -u aos-backup.service -p err` shows these alone.
    for (const f of agents.failed) process.stderr.write(`${process.env.JOURNAL_STREAM ? "<3>" : ""}agent store NOT backed up: ${[f.agent, f.store].filter(Boolean).join("/") || agentsDir}: ${f.error.replace(/\s+/g, " ")}\n`);
    // `path` appears once: setup/aos-backup and setup/aos-deploy read the plane's copy from it.
    out({ backup: r.manifest, path: r.path, pruned: r.pruned, ...(r.copiedTo ? { copiedTo: r.copiedTo } : {}), agents });
  } else if (command === "list") {
    out({ local: listLocal(localDir), ...(destination ? { [destination.label]: await destination.list() } : {}),
      agents: { local: listAgentCopies(localDir), ...(agentDestination ? { [agentDestination.label]: await agentDestination.list() } : {}) } });
  } else if (command === "restore") {
    const from = flag("--from");
    if (!from) throw new Error("restore needs --from <backup.db> or --from latest");
    let backupPath: string;
    if (from === "latest") {
      const name = destination ? (await destination.list()).at(-1) : listLocal(localDir).at(-1);
      if (!name) throw new Error(`no backup in ${destination?.label ?? localDir}`);
      backupPath = destination ? await destination.get(name, join(localDir, "fetched")) : join(localDir, name);
    } else {
      backupPath = from;
    }
    const r = restoreBackup({ dbPath, workspaceDir: dir, backupPath });
    out({ restored: r.marker, marker: r.markerPath, movedAside: r.movedAside, next: "start the plane: it boots with the autopilot stopped and reconciles; read the report back before starting" });
  } else if (command === "restore-agent") {
    const agent = flag("--agent"), from = flag("--from");
    if (!agent || !from) throw new Error("restore-agent needs --agent <id> and --from <copy.sqlite> or --from latest");
    let copyPath = from;
    if (from === "latest") {
      const name = latestAgentCopy(agentDestination ? await agentDestination.list() : listAgentCopies(localDir), agent, flag("--store"));
      copyPath = agentDestination ? await agentDestination.get(name, join(localDir, "fetched")) : join(localDir, name);
    }
    const r = restoreAgentStore({ agentsDir, agent, copyPath });
    out({ restored: r.manifest, store: r.storePath, movedAside: r.movedAside });
  } else {
    throw new Error(`unknown command ${command}: backup | list | restore | restore-agent`);
  }
} catch (err) {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
}
