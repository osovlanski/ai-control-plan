/**
 * The Web shell's deliberately small command surface. These descriptors are
 * presentation and routing metadata only; mutations still go through the
 * existing authenticated API helpers and their previews/confirmations.
 */
export type ShellCapability = "tasks.read" | "sessions.read" | "tasks.create" | "tasks.route" | "approvals.respond" | "tasks.cancel" | "commands.write";

export interface ShellCommandDescriptor {
  name: string;
  usage: string;
  description: string;
  capabilities: readonly ShellCapability[];
  mutation: boolean;
}

export const SHELL_COMMANDS: readonly ShellCommandDescriptor[] = [
  { name: ":help", usage: ":help", description: "Show shell commands and shortcuts", capabilities: [], mutation: false },
  { name: ":status", usage: ":status", description: "Show current task, attention count, and read health", capabilities: ["tasks.read"], mutation: false },
  { name: ":task ls", usage: ":task ls", description: "Focus the task list and report its current rows", capabilities: ["tasks.read"], mutation: false },
  { name: ":task show", usage: ":task show <id>", description: "Select a task and open its inspector", capabilities: ["tasks.read", "sessions.read"], mutation: false },
  { name: ":inbox", usage: ":inbox", description: "Select the first task needing your attention", capabilities: ["tasks.read"], mutation: false },
  { name: ":task new", usage: ":task new <goal>", description: "Create a task and show its route/composition preview", capabilities: ["tasks.create", "tasks.route", "commands.write"], mutation: true },
  { name: ":task route", usage: ":task route <goal>", description: "Preview a new task's route without starting it", capabilities: ["tasks.create", "tasks.route", "commands.write"], mutation: true },
  { name: ":task approve", usage: ":task approve", description: "Approve the focused pending request", capabilities: ["approvals.respond"], mutation: true },
  { name: ":task deny", usage: ":task deny", description: "Ask to deny the focused request; confirm before sending", capabilities: ["approvals.respond"], mutation: true },
  { name: ":task stop", usage: ":task stop", description: "Ask to cancel the selected task; confirm before sending", capabilities: ["tasks.cancel"], mutation: true },
  { name: ":refresh", usage: ":refresh", description: "Refresh the task and event snapshot", capabilities: ["tasks.read"], mutation: false },
] as const;

export type ShellCommand =
  | { kind: "help" | "status" | "list" | "inbox" | "approve" | "deny" | "stop" | "refresh" }
  | { kind: "show"; id: string }
  | { kind: "new" | "route"; goal: string };

export type ShellInput = { kind: "empty" } | { kind: "goal"; goal: string } | { kind: "command"; command: ShellCommand } | { kind: "invalid"; message: string };

/** A leading colon opts into commands; plain text remains a mission goal. */
export function parseShellInput(input: string): ShellInput {
  const value = input.trim();
  if (!value) return { kind: "empty" };
  if (!value.startsWith(":")) return { kind: "goal", goal: value };
  const [head, subcommand, ...rest] = value.slice(1).split(/\s+/);
  const arg = rest.join(" ").trim();
  if (head === "help" && !subcommand) return { kind: "command", command: { kind: "help" } };
  if (head === "status" && !subcommand) return { kind: "command", command: { kind: "status" } };
  if (head === "inbox" && !subcommand) return { kind: "command", command: { kind: "inbox" } };
  if (head === "refresh" && !subcommand) return { kind: "command", command: { kind: "refresh" } };
  if (head === "task") {
    if (subcommand === "ls" && !arg) return { kind: "command", command: { kind: "list" } };
    if (subcommand === "show" && arg) return { kind: "command", command: { kind: "show", id: arg } };
    if ((subcommand === "new" || subcommand === "route") && arg) return { kind: "command", command: { kind: subcommand, goal: arg } };
    if (subcommand === "approve" && !arg) return { kind: "command", command: { kind: "approve" } };
    if (subcommand === "deny" && !arg) return { kind: "command", command: { kind: "deny" } };
    if (subcommand === "stop" && !arg) return { kind: "command", command: { kind: "stop" } };
  }
  const known = SHELL_COMMANDS.map(command => command.usage).join(", ");
  return { kind: "invalid", message: `Unsupported or incomplete command. Try :help. Commands: ${known}` };
}

/** Return a completion only while the input is an unambiguous command prefix. */
export function completeShellInput(input: string): string | null {
  const value = input.trimStart();
  if (!value.startsWith(":")) return null;
  const lower = value.toLowerCase();
  const matches = SHELL_COMMANDS.filter(command => !command.usage.includes("<") && command.usage.toLowerCase().startsWith(lower));
  if (!matches.length) return null;
  const exact = matches.find(command => command.usage.toLowerCase() === lower);
  if (exact) return exact.usage;
  return matches[0]!.usage;
}
