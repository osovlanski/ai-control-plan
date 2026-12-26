/**
 * Hide secrets in rows saved before the redaction rules knew their format. It prints counts and
 * file names, never a value (docs/autopilot/restore-runbook.md, "Cleaning old secrets").
 *
 *   node --import tsx src/bin/clean-secrets.ts
 *       Dry run: opens the database read-only and counts. The plane may keep running.
 *   node --import tsx src/bin/clean-secrets.ts --apply
 *       The plane must be stopped. Takes a local backup, changes the rows, rewrites the file.
 *       It can't be undone except by restoring a backup, which brings the secrets back.
 *
 * `--db <path>` checks another copy, such as a restored backup.
 */
import { dirname, join, resolve } from "node:path";
import { loadConfig } from "../config.js";
import { applyCleanup, otherCopies, previewCleanup } from "../modules/secret-cleanup.js";

try {
  const args = process.argv.slice(2).filter((a) => a !== "--");
  let apply = false;
  let db: string | undefined;
  while (args.length) {
    const arg = args.shift();
    if (arg === "--apply") apply = true;
    else if (arg === "--db" && args[0] && !args[0].startsWith("--")) db = resolve(args.shift()!);
    else throw new Error("usage: clean-secrets [--apply] [--db <path>]");
  }
  // Another copy brings its own folder, so nothing of the configured workspace is read or locked.
  const config = db ? undefined : loadConfig(process.env, { checkOnly: true });
  const dbPath = db ?? config!.dbPath;
  const dir = config?.dir ?? dirname(dbPath);
  const localDir = config?.autopilot.backup?.localDir ?? join(dir, "backups");
  const report = apply
    ? await applyCleanup({ dbPath, dir, localDir, keepDays: config?.autopilot.backup?.keepDays ?? 7 })
    : previewCleanup(dbPath);
  process.stdout.write(JSON.stringify({ mode: apply ? "applied" : "dry run, nothing changed", ...report, copiesWithOldValues: otherCopies(dbPath, localDir) }, null, 2) + "\n");
} catch (err) {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
}
