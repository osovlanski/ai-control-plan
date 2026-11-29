import { createInterface } from "node:readline";
import { parseArgs, stripVTControlCharacters } from "node:util";
import { redactSecrets } from "@agent-plane/core";
import type { TaskSummary } from "../../web/src/api.js";
import { PlaneError } from "./client.js";
import { inboxRows, inboxText, readInbox } from "./inbox.js";
import { runSession } from "./session.js";
import { shellBanner } from "./shell-banner.js";
import { runTask, type TaskDeps } from "./task.js";

export const USAGE = `usage: aos shell [--api <origin>] [--credential <path>]

List recent missions and choose one by number. Inspect its details and Harness
sessions, or follow events. Ctrl+C returns from event follow to the mission;
i opens the inbox, b returns to the list and q exits. Requires an interactive terminal.

Capabilities: tasks.read, sessions.read, events.read, events.stream.
Exit codes: 0 ok, 1 failure, 2 usage.`;

type ShellDeps = TaskDeps & { input: NodeJS.ReadStream; output: NodeJS.WriteStream };

function parse(argv: string[]) {
  return parseArgs({ args: argv, options: {
    api: { type: "string" },
    credential: { type: "string" },
    help: { type: "boolean", short: "h" },
  } }).values;
}

export async function runShell(argv: string[], deps: ShellDeps): Promise<number> {
  let args: ReturnType<typeof parse>;
  try { args = parse(argv); } catch (e) {
    deps.err(`${e instanceof Error ? e.message : String(e)}\n\n${USAGE}`);
    return 2;
  }
  if (args.help) { deps.out(USAGE); return 0; }
  if (!deps.input.isTTY || !deps.output.isTTY) {
    deps.err("aos shell requires an interactive terminal. Use aos task ls for scripted reads.");
    return 2;
  }

  const output = (text: string) => deps.out(redactSecrets(stripVTControlCharacters(text)));
  const child = { connect: deps.connect, out: output, err: deps.err };
  const options = { api: args.api, credential: args.credential };
  const flags = [
    ...(args.api === undefined ? [] : ["--api", args.api]),
    ...(args.credential === undefined ? [] : ["--credential", args.credential]),
  ];
  const terminal = createInterface({ input: deps.input, output: deps.output, terminal: true });
  const lines = terminal[Symbol.asyncIterator]();
  const closed = new AbortController();
  let watch: AbortController | undefined;
  terminal.on("close", () => { closed.abort(); watch?.abort(); });
  terminal.on("SIGINT", () => {
    if (watch) watch.abort();
    else terminal.close();
  });
  const read = async (prompt: string) => {
    if (closed.signal.aborted) return "q";
    terminal.setPrompt(prompt);
    terminal.prompt();
    const next = await lines.next();
    return next.done ? "q" : next.value.trim();
  };

  async function inspect(id: string) {
    await runTask(["show", id, ...flags], child);
    if (!closed.signal.aborted) await runSession(["ls", id, ...flags], child);
  }

  try {
    const color = process.env.NO_COLOR === undefined && (deps.output.getColorDepth?.() ?? 1) >= 8;
    deps.out(shellBanner(deps.output.columns ?? 80, color));
    let inboxMode = false;
    while (!closed.signal.aborted) {
      let missionIds: string[];
      if (inboxMode) {
        const inbox = await readInbox(deps.connect, options, closed.signal);
        if (closed.signal.aborted) break;
        const { attention, deliveries } = inboxRows(inbox);
        missionIds = [...attention, ...deliveries].map(row => row.taskId);
        output(inboxText(inbox, true));
      } else {
        const tasks = await deps.connect("tasks.read", options)
          .request<TaskSummary[]>("GET", "/api/tasks", { signal: closed.signal });
        if (!Array.isArray(tasks)) throw new PlaneError("The plane did not return a task list");
        if (closed.signal.aborted) break;
        const recent = tasks.slice(0, 20);
        missionIds = recent.map(task => task.id);
        if (!recent.length) output("No missions yet.");
        for (const [index, task] of recent.entries()) {
          const goal = task.goal.replace(/\s+/g, " ").trim();
          output(`${index + 1}. ${task.id} · ${task.stage?.value ?? task.state} · ${goal.length > 84 ? `${goal.slice(0, 83)}…` : goal}`);
        }
      }

      const toggle = inboxMode ? "b back" : "i inbox";
      const prompt = `${inboxMode ? "Inbox" : "Mission"} [number, ${toggle}, r refresh, q quit] > `;
      const toggleKey = inboxMode ? "b" : "i";
      let choice = await read(prompt);
      let taskId: string | undefined;
      while (choice !== "q" && choice !== "r" && choice !== toggleKey) {
        taskId = /^[1-9]\d*$/.test(choice) ? missionIds[Number(choice) - 1] : undefined;
        if (taskId) break;
        choice = await read(prompt);
      }
      if (choice === "q") break;
      if (choice === toggleKey) inboxMode = !inboxMode;
      if (!taskId) continue;

      await inspect(taskId);
      while (!closed.signal.aborted) {
        const action = await read("Mission [w watch, r refresh, b back, q quit] > ");
        if (action === "q") return 0;
        if (action === "b") break;
        if (action === "r") { await inspect(taskId); continue; }
        if (action !== "w") { output("Choose w, r, b or q."); continue; }
        watch = new AbortController();
        output("Following events. Press Ctrl+C to return to the mission.");
        try {
          await runTask(["events", taskId, "--follow", ...flags], { ...child, signal: watch.signal });
        } finally {
          watch = undefined;
        }
      }
    }
    return 0;
  } catch (err) {
    if (closed.signal.aborted) return 0;
    deps.err(redactSecrets(stripVTControlCharacters(`aos shell: ${err instanceof Error ? err.message : String(err)}`)));
    return 1;
  } finally {
    terminal.close();
  }
}
