import { createInterface } from "node:readline";
import { parseArgs, stripVTControlCharacters } from "node:util";
import { redactSecrets } from "@agent-plane/core";
import type { TaskSummary } from "../../web/src/api.js";
import { PlaneError } from "./client.js";
import { inboxRows, inboxText, readInbox } from "./inbox.js";
import { driveGoal } from "./run.js";
import { runSession } from "./session.js";
import { shellBanner } from "./shell-banner.js";
import { readVersion, versionName } from "./version.js";
import { runStatus, type StatusDeps } from "./status.js";
import { runTask, type TaskDeps } from "./task.js";

export const USAGE = `usage: aos shell [--plan-dir <path> --plan-workspace <id>] [--repo <alias|path>] [--run-as agent] [--api <origin>] [--credential <path>]

List recent missions and choose one by number. Inspect its details and Harness
sessions, or follow events. Ctrl+C returns from event follow to the mission;
i opens the inbox, b returns to the list and q exits. Requires an interactive terminal.

Type a request in plain language to create a task for the --repo (or /repo)
repository. The shell shows its route, eligible assistants, composition and
advisory estimate, and starts it only after you answer y. It then follows the
run's events, asks for every tool approval and prints the result and verification.
/help lists the commands.

Capabilities: tasks.read, sessions.read, events.read, events.stream; for requests also
commands.write, tasks.start and routing.read; /status also reads schedules.read.
Exit codes: 0 ok, 1 failure, 2 usage.`;

const SHELL_HELP = `Commands:
  <request>              create a task from plain language, preview it, and ask before starting
  <number>               open a listed mission (w watch, r refresh, b back)
  /missions              list recent missions
  /inbox                 missions needing you and unresolved deliveries (i / b toggle it)
  /status                plane health (the aos status readout)
  /plan <request>        preview phases and shadow choices without creating tasks
  /repo [<alias|path>]   show or set the repository for new requests
  /help                  this help
  /quit                  exit (also q)

At a preview: y starts the shown composition, n leaves the task created, a <assistant> re-routes it.
While a run is followed: each tool approval asks y, n or d; Ctrl+C detaches and the run continues.
Not supported here: shell commands (! or $), follow-up messages to a running task and saved
conversation history. Use aos task for every other task action.`;

const COMMANDS = ["plan", "help", "missions", "inbox", "status", "repo", "quit", "exit"] as const;
type Command = typeof COMMANDS[number];

type ShellInput =
  | { kind: "empty" }
  | { kind: "key"; key: string }
  | { kind: "select"; index: number }
  | { kind: "command"; command: Command; arg: string }
  | { kind: "unknown-command"; text: string }
  | { kind: "refused"; reason: string }
  | { kind: "goal"; goal: string };

/**
 * What one line typed at a list prompt means. Pure. Single keys and numbers keep their mission
 * browser meaning; a slash command is never turned into a task goal, and neither is a line that
 * asks for a shell command, because the shell runs no process of its own.
 */
function classifyInput(line: string, keys: readonly string[]): ShellInput {
  const text = line.trim();
  if (!text) return { kind: "empty" };
  if (keys.includes(text.toLowerCase())) return { kind: "key", key: text.toLowerCase() };
  if (/^[1-9]\d*$/.test(text)) return { kind: "select", index: Number(text) - 1 };
  if (text.startsWith("/")) {
    const [, name = "", arg = ""] = /^\/(\S*)\s*(.*)$/s.exec(text) ?? [];
    const command = COMMANDS.find(c => c === name.toLowerCase());
    return command ? { kind: "command", command, arg: arg.trim() } : { kind: "unknown-command", text: `/${name}` };
  }
  if (/^[!$]/.test(text)) return { kind: "refused", reason: "The shell does not run shell commands. Describe the work as a request instead." };
  if (text.length === 1 || /^\d+$/.test(text)) return { kind: "refused", reason: `Unknown key ${JSON.stringify(text)}. Type /help for commands.` };
  return { kind: "goal", goal: text };
}

type ShellDeps = TaskDeps & Pick<StatusDeps, "connect"> & { input: NodeJS.ReadStream; output: NodeJS.WriteStream };

function parse(argv: string[]) {
  return parseArgs({ args: argv, options: {
    "plan-dir": { type: "string" },
    "plan-workspace": { type: "string" },
    repo: { type: "string" },
    "run-as": { type: "string" },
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
  if (args["run-as"] !== undefined && args["run-as"] !== "agent") {
    deps.err(`--run-as accepts only agent\n\n${USAGE}`);
    return 2;
  }
  if (args.repo !== undefined && !args.repo.trim()) {
    deps.err(`--repo needs an alias or path\n\n${USAGE}`);
    return 2;
  }
  if (!deps.input.isTTY || !deps.output.isTTY) {
    deps.err("aos shell requires an interactive terminal. Use aos task ls for scripted reads.");
    return 2;
  }

  const output = (text: string) => deps.out(redactSecrets(stripVTControlCharacters(text)));
  const error = (text: string) => deps.err(redactSecrets(stripVTControlCharacters(text)));
  const child = { connect: deps.connect, out: output, err: error };
  const options = { api: args.api, credential: args.credential };
  const flags = [
    ...(args.api === undefined ? [] : ["--api", args.api]),
    ...(args.credential === undefined ? [] : ["--credential", args.credential]),
  ];
  let repo = args.repo?.trim();
  const terminal = createInterface({ input: deps.input, output: deps.output, terminal: true });
  const closed = new AbortController();
  // One line queue for every prompt, so a prompt can be cancelled (Ctrl+C) without the
  // abandoned read swallowing the next line the operator types.
  const queued: string[] = [];
  let waiter: ((line: string | null) => void) | undefined;
  let watch: AbortController | undefined;
  terminal.on("line", line => {
    if (waiter) { const resolve = waiter; waiter = undefined; resolve(line); } else queued.push(line);
  });
  terminal.on("close", () => { closed.abort(); watch?.abort(); waiter?.(null); waiter = undefined; });
  terminal.on("SIGINT", () => {
    if (watch) {
      queued.length = 0;
      watch.abort();
    } else terminal.close();
  });
  const read = (prompt: string, signal?: AbortSignal): Promise<string | null> => {
    if (closed.signal.aborted || signal?.aborted) return Promise.resolve(null);
    terminal.setPrompt(prompt);
    terminal.prompt();
    const line = queued.shift();
    if (line !== undefined) return Promise.resolve(line.trim());
    return new Promise(resolve => {
      const cancel = () => { if (waiter === settle) waiter = undefined; resolve(null); };
      const settle = (value: string | null) => { signal?.removeEventListener("abort", cancel); resolve(value?.trim() ?? null); };
      waiter = settle;
      signal?.addEventListener("abort", cancel, { once: true });
    });
  };

  async function inspect(id: string) {
    await runTask(["show", id, ...flags], child);
    if (!closed.signal.aborted) await runSession(["ls", id, ...flags], child);
  }

  /** Runs one slash command. Returns the next view, "quit", or undefined to stay put. */
  async function command(input: Extract<ShellInput, { kind: "command" }>): Promise<"missions" | "inbox" | "quit" | undefined> {
    switch (input.command) {
      case "plan":
        try {
          const { shellPlan } = await import("./shell-plan.js");
          output(shellPlan(input.arg, { repo, lane: args["run-as"] === "agent" ? "agent" : "plane",
            directory: args["plan-dir"], workspace: args["plan-workspace"] }));
        } catch {
          error("Plan unavailable. Check repository, workspace, lane, snapshot freshness and approvals.");
        }
        return undefined;
      case "help": output(SHELL_HELP); return undefined;
      case "missions": return "missions";
      case "inbox": return "inbox";
      case "quit": case "exit": return "quit";
      case "status": await runStatus([...flags], child); return undefined;
      case "repo":
        if (input.arg) repo = input.arg;
        output(repo ? `Repository for new requests: ${repo}` : "No repository set. Use /repo <alias|path>.");
        return undefined;
    }
  }

  /** A plain-language request: the same create → preview → confirm → follow → result flow as aos run. */
  async function request(goal: string) {
    if (!repo) {
      output("No repository is set for new requests. Use /repo <alias|path> (an mcp.repos alias or an allowlisted path), then type the request again.");
      return;
    }
    watch = new AbortController();
    try {
      output(`Request: ${goal}\nRepository: ${repo}${args["run-as"] ? ` · run as ${args["run-as"]}` : ""}`);
      const signal = watch.signal;
      await driveGoal(goal, { repo, runAs: args["run-as"], conversational: true }, child, options, {
        print: output,
        ask: prompt => {
          // Require an answer entered after the preview or approval is shown.
          queued.length = 0;
          if (terminal.line) terminal.write(null, { ctrl: true, name: "u" });
          return read(`${prompt} > `, signal);
        },
        signal,
      });
    } catch (e) {
      if (closed.signal.aborted) return;
      const detail = e instanceof Error ? e.message : String(e);
      const drift = e instanceof PlaneError && ["route_changed", "composition_drift"].includes(e.reason ?? "");
      error(`aos shell: ${detail}${drift ? " Preview the task again with aos task compose before confirming a new digest." : ""}`);
    } finally {
      watch = undefined;
    }
  }

  try {
    const color = process.env.NO_COLOR === undefined && (deps.output.getColorDepth?.() ?? 1) >= 8;
    // The plane's own version, not this package's. When it cannot be read, the list below says why.
    const version = await readVersion(deps.connect("tasks.read", options), closed.signal).catch(() => null);
    if (closed.signal.aborted) return 0;
    deps.out(shellBanner(deps.output.columns ?? 80, color, version ? redactSecrets(versionName(version)) : undefined));
    output("Type a request, a mission number, or /help.");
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

      const toggleKey = inboxMode ? "b" : "i";
      const prompt = `${inboxMode ? "Inbox" : "Mission"} [number, ${inboxMode ? "b back" : "i inbox"}, r refresh, q quit] or a request > `;
      let taskId: string | undefined;
      let next: "list" | "missions" | "inbox" | "quit" | undefined;
      while (!next) {
        const line = await read(prompt);
        if (line === null) { next = "quit"; break; }
        const input = classifyInput(line, ["q", "r", toggleKey]);
        if (input.kind === "key") next = input.key === "q" ? "quit" : input.key === "r" ? "list" : inboxMode ? "missions" : "inbox";
        else if (input.kind === "select") {
          taskId = missionIds[input.index];
          if (taskId) next = "list";
          else output(`No mission ${input.index + 1} in this list.`);
        } else if (input.kind === "command") next = await command(input);
        else if (input.kind === "unknown-command") output(`Unknown command ${input.text}. Type /help for commands.`);
        else if (input.kind === "refused") output(input.reason);
        else if (input.kind === "goal") {
          await request(input.goal);
          next = closed.signal.aborted ? "quit" : "list";
        }
      }
      if (next === "quit") break;
      if (next === "missions") inboxMode = false;
      if (next === "inbox") inboxMode = true;
      if (!taskId) continue;

      await inspect(taskId);
      while (!closed.signal.aborted) {
        const action = await read("Mission [w watch, r refresh, b back, q quit] > ");
        if (action === null || action === "q" || action === "/quit" || action === "/exit") return 0;
        if (action === "b") break;
        if (action === "/missions" || action === "/inbox") { inboxMode = action === "/inbox"; break; }
        if (action === "r") { await inspect(taskId); continue; }
        if (action === "/help") { output(SHELL_HELP); continue; }
        if (action === "/status") { await runStatus([...flags], child); continue; }
        if (action !== "w") { output("Choose w, r, b or q, or /missions, /inbox, /status, /help, /quit."); continue; }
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
    error(`aos shell: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  } finally {
    terminal.close();
  }
}
