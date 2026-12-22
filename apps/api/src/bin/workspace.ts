/**
 * Agentic OS D-2: close and reopen this workspace, on the machine the plane runs on.
 *
 *   read -rs AOS_WORKSPACE_SECRET && export AOS_WORKSPACE_SECRET      # from `rotate-workspace`
 *   pnpm --filter @agent-plane/api workspace status
 *   pnpm --filter @agent-plane/api workspace close --minutes 30 --reason upgrade
 *   pnpm --filter @agent-plane/api workspace wait --minutes 30        # after the limit, or after an interruption
 *   pnpm --filter @agent-plane/api workspace reopen --seen 7@<epoch> --reason upgrade-done
 *
 * `close` refuses new work at once and lets running sessions finish. When the time is up and something still runs it
 * names it and exits 3: the workspace stays closing, nothing was stopped, and nothing reopens by itself.
 * `reopen` needs the position `status` printed, so nobody reopens a state they have not looked at.
 */
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { registerSecret } from "@agent-plane/core";
import { credentialPath, readCredential } from "../auth/credential-file.js";
import { loadConfig } from "../config.js";
import type { AdmissionStatus } from "../modules/admission-drain.js";

export interface WorkspaceCommandDeps {
  origin: string;
  /** An ordinary credential, for `status`. */
  reader: string;
  /** The `workspace.control` secret. */
  secret?: string;
  print(line: string): void;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

class CommandError extends Error {}
class WrongUse extends Error {}

/** Returns the exit code: 0 done, 1 refused or failed, 2 wrong use, 3 the operator has to decide. */
export async function runWorkspaceCommand(argv: string[], d: WorkspaceCommandDeps): Promise<number> {
  const http = d.fetch ?? fetch; const sleep = d.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms))); const now = d.now ?? Date.now;

  async function call(method: "GET" | "POST", path: string, body?: object): Promise<AdmissionStatus> {
    const token = method === "GET" ? d.reader : d.secret;
    if (!token) throw new CommandError("Set AOS_WORKSPACE_SECRET first (read -rs AOS_WORKSPACE_SECRET && export AOS_WORKSPACE_SECRET)");
    // A lost answer is asked again with the same operation id, which the plane answers from its history.
    for (let left = 3; ; left--) {
      let res: Response;
      try {
        res = await http(d.origin + path, { method, redirect: "error", headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
      } catch {
        if (left <= 1) throw new CommandError(`The plane does not answer at ${d.origin}. Run status before you try again.`);
        await sleep(1_000); continue;
      }
      const answer = await res.json().catch(() => ({})) as { error?: string; reason?: string; status?: AdmissionStatus };
      if (res.ok) return method === "GET" ? answer as unknown as AdmissionStatus : answer.status!;
      if (answer.reason === "outstanding" && answer.status) return answer.status;
      if (res.status === 404) throw new CommandError("This plane does not enforce workspace admission");
      throw new CommandError(`${answer.error ?? `HTTP ${res.status}`} (nothing was changed)`);
    }
  }
  const read = () => call("GET", "/api/admission");
  const send = (action: "close" | "settle" | "reopen", seen: AdmissionStatus, reason: string, extra: object = {}) => {
    const { workspace, epoch, generation, phase, prior } = seen;
    return call("POST", `/api/admission/${action}`, { operation: `${action}-${randomUUID()}`, reason, expected: { workspace, epoch, generation, phase, prior }, ...extra });
  };
  const position = (s: AdmissionStatus) => `${s.generation}@${s.epoch}`;
  function show(s: AdmissionStatus): void {
    d.print(`${s.workspace}: ${s.phase}${s.generation === null ? "" : `, position ${position(s)}, since ${s.since}`}`);
    for (const o of s.outstanding) d.print(`  still running: ${o.kind} ${o.id} (${o.state})${o.taskId && o.taskId !== o.id ? `, task ${o.taskId}` : ""}, since ${o.since}`);
    if (s.deadline) d.print(`  time limit: ${s.deadline}`);
    if (s.phase !== "open") d.print(`  starts by itself after a reopen: ${s.demand.waits} waiting task(s), ${s.demand.schedules} schedule(s), ${s.demand.queuedRuns} queued run(s)`);
    if (s.phase === "unknown") d.print("  The admission state is missing or damaged. New work is refused.");
  }
  async function drain(s: AdmissionStatus, until: number, reason: string): Promise<number> {
    for (;;) {
      if (s.phase === "closing" && s.canSettle) s = await send("settle", s, reason);
      if (s.phase !== "closing") { show(s); return s.phase === "closed" ? 0 : 1; }
      if (now() >= until) {
        show(s);
        d.print("The time is up and the workspace is still closing. Nothing was stopped. Wait longer with `wait --minutes N`, or cancel the tasks above yourself and then run `wait`.");
        return 3;
      }
      await sleep(Math.min(2_000, Math.max(1, until - now())));
      s = await read();
    }
  }

  try {
    const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { minutes: { type: "string" }, reason: { type: "string" }, seen: { type: "string" } } });
    const [command, ...rest] = positionals;
    const minutes = Number(values.minutes);
    const needMinutes = () => { if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1_440) throw new WrongUse("--minutes must be a whole number from 1 to 1440"); };
    const needReason = () => { if (!values.reason) throw new WrongUse("--reason is needed: a short code without spaces, such as upgrade"); return values.reason; };
    if (rest.length) throw new WrongUse("one command at a time");
    if (command === "status") { show(await read()); return 0; }
    if (command === "close") {
      needMinutes(); const reason = needReason();
      const s = await read();
      if (s.phase !== "open") { show(s); d.print(s.phase === "closing" ? "Already closing. Continue with `wait --minutes N`." : "Nothing to close."); return s.phase === "closed" ? 0 : 1; }
      const closing = await send("close", s, reason, { drainMinutes: minutes });
      d.print("New work is refused from now on. Waiting for what is running.");
      return await drain(closing, now() + minutes * 60_000, reason);
    }
    if (command === "wait") {
      needMinutes();
      const s = await read();
      if (s.phase !== "closing") { show(s); return s.phase === "closed" ? 0 : 1; }
      return await drain(s, now() + minutes * 60_000, values.reason ?? "drained");
    }
    if (command === "reopen") {
      const reason = needReason(); const s = await read();
      if (values.seen !== position(s)) { show(s); throw new CommandError("--seen must be the position shown above. Read it, then run the command again"); }
      show(await send("reopen", s, reason));
      d.print("New work is accepted. The Autopilot was not started.");
      return 0;
    }
    throw new WrongUse("use status, close, wait or reopen");
  } catch (err) {
    if (err instanceof CommandError) { d.print(err.message); return 1; }
    if (err instanceof WrongUse || (err as { code?: string }).code?.startsWith("ERR_PARSE_ARGS")) { d.print((err as Error).message); return 2; }
    throw err;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const config = loadConfig();
  const secret = process.env.AOS_WORKSPACE_SECRET;
  if (secret) registerSecret(secret);
  const reader = readCredential(credentialPath(config.dir)).secrets.at(-1)!.secret;
  process.exitCode = await runWorkspaceCommand(process.argv.slice(2).filter(a => a !== "--"), { origin: `http://${config.api.host}:${config.api.port}`, reader, ...(secret ? { secret } : {}), print: line => console.log(line) });
}
