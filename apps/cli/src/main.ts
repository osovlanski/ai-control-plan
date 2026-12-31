#!/usr/bin/env node
/**
 * `aos`: the operator CLI over the Control Plane's own routes. Run it as `pnpm exec aos …` (the
 * package's `bin`, which prints only the command's own output, so `--json` pipes cleanly) or
 * `pnpm -s aos …` from the repository root. See the groups below.
 */
import { explain, EXPLAIN_USAGE } from "./explain.js";
import { connect } from "./client.js";
import { runInbox, USAGE as INBOX_USAGE } from "./inbox.js";
import { runIdeas, USAGE as IDEAS_USAGE } from "./ideas.js";
import { runModels, USAGE as MODELS_USAGE } from "./models.js";
import { AUTOPILOT_USAGE, runOperatorRead, SCHEDULE_USAGE } from "./operator-reads.js";
import { runRetro } from "./retro.js";
import { runGoal, USAGE as RUN_USAGE } from "./run.js";
import { runRuntimes, USAGE as RUNTIMES_USAGE } from "./runtimes.js";
import { runSession, USAGE as SESSION_USAGE } from "./session.js";
import { runShell, USAGE as SHELL_USAGE } from "./shell.js";
import { runStatus, USAGE as STATUS_USAGE } from "./status.js";
import { runTask, USAGE as TASK_USAGE } from "./task.js";
import { runVersion, USAGE as VERSION_USAGE } from "./version.js";

export const USAGE = `usage: aos <group> [<command>] [options]

Groups:
  run         create, review, start and follow one task
  shell       interactive mission browser and task requests
  inbox       missions needing attention and unresolved delivery
  status      one read-only health readout of the plane
  version     which version runs on the plane, when it was installed, and what its update does next
  task        task inspection and actions: ls, show, status, wait, context, notes, checkpoint, restart, handoff, handoffs, approvals, approve, deny, attach, events, verdict, comparison, composition, routing, provenance, reviews, review, fix, review-loop, estimate, new, route, compose, start, run-now, stop
  session     Harness session reads: ls, show
  ideas       planning drafts: ls, show, tasks, create-task, preview, add, edit
  autopilot   state, morning report, attempt acceptance and cited retro reads
  schedule    recurring schedule reads: ls, show
  models      model catalog reads: ls, show
  operator    explain an offline shadow plan from stdin
  runtimes    the runtime catalogue, lifecycle, sync, test, disable and enable

Exit codes (every command): 0 ok, 1 failure, 2 usage. Each group's help says what 1 covers.

${RUN_USAGE}

${SHELL_USAGE}

${INBOX_USAGE}

${STATUS_USAGE}

${VERSION_USAGE}

${TASK_USAGE}

${SESSION_USAGE}

${IDEAS_USAGE}

${AUTOPILOT_USAGE}

${SCHEDULE_USAGE}

${MODELS_USAGE}

${EXPLAIN_USAGE}

${RUNTIMES_USAGE}`;

export async function main(argv: string[]): Promise<number> {
  const [group, ...rest] = argv;
  if (group === "operator") return explain(rest, process.stdin, console.log, console.error);
  if (group === "run") {
    return runGoal(rest, {
      connect,
      input: process.stdin,
      out: (text) => process.stdout.write(`${text}\n`),
      err: (text) => process.stderr.write(`${text}\n`),
    });
  }
  if (group === "inbox") {
    return runInbox(rest, {
      connect,
      out: (text) => process.stdout.write(`${text}\n`),
      err: (text) => process.stderr.write(`${text}\n`),
    });
  }
  if (group === "shell") {
    return runShell(rest, {
      connect,
      input: process.stdin,
      output: process.stdout,
      out: (text) => process.stdout.write(`${text}\n`),
      err: (text) => process.stderr.write(`${text}\n`),
    });
  }
  if (group === "autopilot" && rest[0] === "retro") {
    return runRetro(rest.slice(1), {
      connect,
      out: (text) => process.stdout.write(`${text}\n`),
      err: (text) => process.stderr.write(`${text}\n`),
    });
  }
  if (group === "autopilot" || group === "schedule") {
    return runOperatorRead(group, rest, {
      connect,
      out: (text) => process.stdout.write(`${text}\n`),
      err: (text) => process.stderr.write(`${text}\n`),
    });
  }
  if (group === "session") {
    return runSession(rest, {
      connect,
      out: (text) => process.stdout.write(`${text}\n`),
      err: (text) => process.stderr.write(`${text}\n`),
    });
  }
  if (group === "ideas") {
    return runIdeas(rest, {
      connect,
      out: (text) => process.stdout.write(`${text}\n`),
      err: (text) => process.stderr.write(`${text}\n`),
    });
  }
  if (group === "models") {
    return runModels(rest, {
      connect,
      out: (text) => process.stdout.write(`${text}\n`),
      err: (text) => process.stderr.write(`${text}\n`),
    });
  }
  if (group === "runtimes") {
    return runRuntimes(rest, {
      connect: (capability, options) => connect(capability, options),
      out: (text) => process.stdout.write(`${text}\n`),
      err: (text) => process.stderr.write(`${text}\n`),
    });
  }
  if (group === "version" || group === "--version") {
    return runVersion(rest, {
      connect,
      out: (text) => process.stdout.write(`${text}\n`),
      err: (text) => process.stderr.write(`${text}\n`),
    });
  }
  if (group === "status") {
    return runStatus(rest, {
      connect: (capability, options) => connect(capability, options),
      out: (text) => process.stdout.write(`${text}\n`),
      err: (text) => process.stderr.write(`${text}\n`),
    });
  }
  if (group === "task") {
    return runTask(rest, {
      connect: (capability, options) => connect(capability, options),
      out: (text) => process.stdout.write(`${text}\n`),
      err: (text) => process.stderr.write(`${text}\n`),
    });
  }
  if (group === undefined || group === "help" || group === "--help" || group === "-h") {
    (group === undefined ? process.stderr : process.stdout).write(`${USAGE}\n`);
    return group === undefined ? 2 : 0;
  }
  process.stderr.write(`Unknown command group: ${group}\n\n${USAGE}\n`);
  return 2;
}

// Only when tsx runs this file (`pnpm -s aos`); bin/aos.mjs and tests import `main` instead.
if (process.argv[1] && /(?:^|[\\/])main\.ts$/.test(process.argv[1])) {
  process.exitCode = await main(process.argv.slice(2));
}
