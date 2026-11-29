import { parseArgs, stripVTControlCharacters } from "node:util";
import { redactSecrets } from "@agent-plane/core";
import type { SessionDetail, SessionSummary } from "../../web/src/api.js";
import { PlaneError, type ConnectOptions, type PlaneClient } from "./client.js";

interface SessionDeps {
  connect(capability: "sessions.read", options: ConnectOptions): PlaneClient;
  out(text: string): void;
  err(text: string): void;
}

export const USAGE = `usage: aos session <command> [options]

  ls <taskId>      list Harness sessions for a task (GET /api/tasks/:id/sessions)
  show <id>       inspect one Harness session (GET /api/sessions/:id)

Options: --json, --api <origin>, --credential <path>, -h, --help
Capability: sessions.read. Legacy runs without a Harness session appear in aos task show.
Exit codes: 0 ok, 1 failure (including unknown task or session), 2 usage.`;

function parse(argv: string[]) {
  return parseArgs({ args: argv, allowPositionals: true, options: {
    json: { type: "boolean" },
    api: { type: "string" },
    credential: { type: "string" },
    help: { type: "boolean", short: "h" },
  } });
}

function sessionLine(session: Pick<SessionSummary, "sessionId" | "sessionState" | "state" | "assistantId" | "attempt">): string {
  return `${session.sessionId}  ${session.sessionState ?? session.state}  ${session.assistantId}  attempt ${session.attempt}`;
}

function detailText(session: SessionDetail): string {
  return [
    `Session ${sessionLine(session)}`,
    `Task: ${session.taskId} · Request: ${session.executionRequestId}`,
    `Started: ${session.startedAt ?? "unrecorded"} · Ended: ${session.endedAt ?? "unrecorded"}`,
    session.request && `Request source: ${session.request.promptSource} · Requested model: ${session.request.model?.id ?? "unrecorded"}`,
    session.result ? `Outcome: ${session.result.outcome}` : "No result recorded.",
    ...(session.approvals ?? []).map(approval =>
      `Approval ${approval.id}: ${approval.state}${approval.decision ? ` · ${approval.decision}` : ""}`),
  ].filter(Boolean).join("\n");
}

export async function runSession(argv: string[], deps: SessionDeps): Promise<number> {
  const usage = (message?: string) => {
    deps.err(message ? `${message}\n\n${USAGE}` : USAGE);
    return 2;
  };
  let parsed: ReturnType<typeof parse>;
  try { parsed = parse(argv); } catch (err) { return usage(err instanceof Error ? err.message : String(err)); }
  const { values, positionals: [command, id, ...extra] } = parsed;
  if (values.help || command === "help") { deps.out(USAGE); return 0; }
  if (!command) return usage();
  if (command !== "ls" && command !== "show") return usage(`Unknown command: ${command}`);
  if (!id) return usage(`aos session ${command} requires ${command === "ls" ? "a task ID" : "a session ID"}`);
  if (extra.length) return usage(`Unexpected argument: ${extra[0]}`);

  const print = (data: unknown, format: () => string) =>
    deps.out(redactSecrets(values.json ? JSON.stringify(data, null, 2) : stripVTControlCharacters(format())));
  try {
    const client = deps.connect("sessions.read", { api: values.api, credential: values.credential });
    const encoded = encodeURIComponent(id);
    if (command === "ls") {
      const list = await client.request<SessionSummary[]>("GET", `/api/tasks/${encoded}/sessions`);
      if (!Array.isArray(list)) throw new PlaneError("The plane did not return a session list");
      print(list, () => list.length
        ? ["ID  SESSION STATE  ASSISTANT  ATTEMPT", ...list.map(sessionLine)].join("\n")
        : "No Harness sessions recorded for this task.");
    } else {
      const session = await client.request<SessionDetail>("GET", `/api/sessions/${encoded}`);
      print(session, () => detailText(session));
    }
    return 0;
  } catch (err) {
    const message = err instanceof PlaneError && err.status === 404
      ? `Unknown ${command === "ls" ? "task" : "Harness session"} ${JSON.stringify(id)}.`
      : err instanceof Error ? err.message : String(err);
    deps.err(redactSecrets(stripVTControlCharacters(`aos session ${command}: ${message}`)));
    return 1;
  }
}
