import { parseArgs, stripVTControlCharacters } from "node:util";
import { redactSecrets } from "@agent-plane/core";
import type { SessionInput, TaskSummary, Workspace } from "../../web/src/api.js";
import { PlaneError, type ConnectOptions, type PlaneClient } from "./client.js";

interface InboxDeps {
  connect(capability: "tasks.read" | "sessions.read", options: ConnectOptions): PlaneClient;
  out(text: string): void;
  err(text: string): void;
}

type DeliveryEntry = Pick<SessionInput, "id" | "taskId" | "sessionId" | "state" | "reason" | "updatedAt">;

type Delivery =
  | { status: "available"; inputs: DeliveryEntry[] }
  | { status: "disabled" }
  | { status: "unavailable"; reason: string };

export const USAGE = `usage: aos inbox [--json] [--api <origin>] [--credential <path>]

List missions marked needs-you and session inputs with unknown delivery.
Uses tasks.read and, when session input is enabled, sessions.read.
Exit codes: 0 ok (including disabled session input), 1 failure or incomplete read, 2 usage.`;

export async function readInbox(connect: InboxDeps["connect"], options: ConnectOptions, signal?: AbortSignal) {
  const client = connect("tasks.read", options);
  const [tasks, workspace] = await Promise.all([
    client.request<TaskSummary[]>("GET", "/api/tasks", { signal }),
    client.request<Workspace>("GET", "/api/workspace", { signal }).catch((error: unknown) => error instanceof Error ? error : new Error(String(error))),
  ]);
  if (!Array.isArray(tasks)) throw new PlaneError("The plane did not return a task list");
  const attention = tasks.filter(task => task.stage?.value === "needs-you");
  const missingStageCount = tasks.filter(task => !task.stage).length;
  let delivery: Delivery;
  if (workspace instanceof Error) {
    delivery = { status: "unavailable", reason: workspace.message };
  } else if (!workspace || typeof workspace !== "object" || !("sessionInput" in workspace)) {
    delivery = { status: "unavailable", reason: "The workspace does not advertise session input." };
  } else if (!workspace.sessionInput?.enabled) {
    delivery = { status: "disabled" };
  } else {
    try {
      const response = await connect("sessions.read", options).request<{ inputs: SessionInput[] }>("GET", "/api/inputs/unresolved", { signal });
      if (!Array.isArray(response?.inputs)) throw new PlaneError("The plane did not return unresolved inputs");
      delivery = { status: "available", inputs: response.inputs.map(({ id, taskId, sessionId, state, reason, updatedAt }) => ({ id, taskId, sessionId, state, reason, updatedAt })) };
    } catch (error) {
      delivery = { status: "unavailable", reason: error instanceof Error ? error.message : String(error) };
    }
  }
  return { attention, missingStageCount, delivery };
}

export function inboxRows(inbox: Awaited<ReturnType<typeof readInbox>>) {
  const attention = inbox.attention.map(task => ({
    taskId: task.id,
    text: `${task.id} · ${task.stage?.rule ?? task.state} · ${task.goal.replace(/\s+/g, " ")}`,
  }));
  const deliveries = inbox.delivery.status === "available" ? inbox.delivery.inputs.map(input => ({
    taskId: input.taskId,
    text: `${input.taskId} · message ${input.id} · ${input.reason ?? "delivery unknown"}`,
  })) : [];
  return { attention, deliveries };
}

export function inboxText(inbox: Awaited<ReturnType<typeof readInbox>>, numbered = false): string {
  const { attention, deliveries } = inboxRows(inbox);
  const list = (rows: typeof attention, offset: number) =>
    rows.map((row, i) => numbered ? `${offset + i + 1}. ${row.text}` : row.text);
  return [
    "Missions needing attention",
    ...(attention.length ? list(attention, 0) : [inbox.missingStageCount ? "None reported." : "None."]),
    ...(inbox.missingStageCount ? [`Stage unavailable for ${inbox.missingStageCount} mission(s).`] : []),
    "",
    "Unresolved delivery",
    ...(inbox.delivery.status === "available" ? (deliveries.length ? list(deliveries, attention.length) : ["None."])
      : [inbox.delivery.status === "disabled" ? "Session input is disabled." : `Unavailable: ${inbox.delivery.reason}`]),
  ].join("\n");
}

export async function runInbox(argv: string[], deps: InboxDeps): Promise<number> {
  const parse = () => parseArgs({ args: argv, options: {
    json: { type: "boolean" }, api: { type: "string" }, credential: { type: "string" },
    help: { type: "boolean", short: "h" },
  } }).values;
  let args: ReturnType<typeof parse>;
  try { args = parse(); } catch (error) {
    deps.err(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`);
    return 2;
  }
  if (args.help) { deps.out(USAGE); return 0; }
  try {
    const inbox = await readInbox(deps.connect, { api: args.api, credential: args.credential });
    deps.out(redactSecrets(args.json ? JSON.stringify(inbox, null, 2) : stripVTControlCharacters(inboxText(inbox))));
    return inbox.delivery.status === "unavailable" || inbox.missingStageCount > 0 ? 1 : 0;
  } catch (error) {
    deps.err(redactSecrets(`aos inbox: ${error instanceof Error ? error.message : String(error)}`));
    return 1;
  }
}
