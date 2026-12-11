import { createInterface } from "node:readline";
import { parseArgs, stripVTControlCharacters } from "node:util";
import { redactSecrets } from "@agent-plane/core";
import type { CompositionPreview } from "../../web/src/api.js";
import { specRows } from "../../web/src/composition-format.js";
import { verificationCheckView } from "../../web/src/orbital.js";
import { PlaneError } from "./client.js";
import { answerApproval, composedDigest, composeTask, createTask, routeTask, startTask, startText } from "./task-actions.js";
import { approvalText, followTask, readApprovals, readTaskStatus, type TaskConnectOptions, type TaskDeps } from "./task.js";

export const USAGE = `usage: aos run "<goal>" --repo <alias|path> [--run-as agent] [--assistant <id>] [--model <id>] [--yes]

Creates a task, previews its route and composition, then asks before starting the reviewed digest.
--yes confirms the start. Tool approvals always require an explicit decision.
--repo accepts an mcp.repos alias or an allowlisted absolute path.
--model requests a model override and changes the composition digest.
--api <origin> and --credential <path> select the local plane and credential.

Exit codes: 0 completed or declined/detached by the operator, 1 failure or blocked run, 2 usage.`;

function parse(argv: string[]) {
  return parseArgs({
    args: argv, allowPositionals: true,
    options: {
      repo: { type: "string" }, "run-as": { type: "string" }, assistant: { type: "string" },
      model: { type: "string" }, yes: { type: "boolean" }, help: { type: "boolean", short: "h" },
      api: { type: "string" }, credential: { type: "string" },
    },
  });
}

function previewText(preview: CompositionPreview, digest: string): string {
  const spec = preview.specDraft!;
  const model = spec.model.primary.id;
  const stage = preview.decision.stages.find(s => s.stage === "harness_model");
  const ref = stage?.chosen[0];
  const assistant = ref?.endsWith(`/${model}`) ? ref.slice(0, -model.length - 1) : ref;
  // The decision publishes model provenance in the stage's why text.
  const source = stage?.why.split(`; model ${model} from `)[1];
  const why = source?.startsWith("a selector K13 committed in applied mode") ? "K13 choice applied"
    : source?.startsWith("the operator's stage-2 override") ? "operator override, changes the digest"
    : source?.startsWith("the task's model override") ? "task override"
    : source?.startsWith("the manifest's first model") ? "default, no selection applied"
    : source ?? "source unavailable";
  const rows = specRows(spec);
  const caps = rows.filter(row => row.label.endsWith(" cap"));
  const provisioning = spec.provisioning;
  return [
    `Assistant: ${assistant ?? "unavailable"}`,
    `Model: ${model} (${why})`,
    `Permission: ${spec.policy.permission}`,
    `Provisioning: ${provisioning.requested}${provisioning.achieved ? ` / ${provisioning.achieved}` : ""}`,
    `Caps: ${caps.every(row => row.value === "no cap set") ? "no cap" : caps.map(row => `${row.label} ${row.value}`).join(" · ")}`,
    `Digest: ${digest}`,
  ].join("\n");
}

function resultText(result: Awaited<ReturnType<typeof readTaskStatus>>): string {
  const checks = result.verification?.checks.map(check => `${check.name} ${verificationCheckView(check).label}`).join(" · ");
  const count = (value: unknown) => typeof value === "number" ? value : "unknown";
  return [
    `Task ${result.taskId} · ${result.state}`,
    `Verdict: ${result.verdict?.label ?? "unavailable"}`,
    `Checks: ${checks || (result.verification ? "none" : "unavailable")}`,
    `Run: ${result.runId ?? "none"}`,
    `Tokens: ${count(result.usage?.inputTokens)} in / ${count(result.usage?.outputTokens)} out`,
    `Branch: ${result.branch ?? "none recorded"}`,
  ].join("\n");
}

function shellWord(word: string): string {
  return /^[\w.\/:@-]+$/.test(word) ? word : "'" + word.replaceAll("'", "'\\''") + "'";
}

function approvalCommand(action: string, taskId: string, requestId: string, opts: TaskConnectOptions): string {
  const words = ["aos", "task", action, taskId, "--request", requestId];
  if (opts.api) words.push("--api", opts.api);
  if (opts.credential) words.push("--credential", opts.credential);
  return words.map(shellWord).join(" ");
}

export async function runGoal(argv: string[], deps: TaskDeps & { input: NodeJS.ReadableStream }): Promise<number> {
  const usage = (message: string) => { deps.err(`${message}\n\n${USAGE}`); return 2; };
  let parsed: ReturnType<typeof parse>;
  try { parsed = parse(argv); } catch (e) { return usage(e instanceof Error ? e.message : String(e)); }
  const { values, positionals: [goal, ...extra] } = parsed;
  if (values.help) { deps.out(USAGE); return 0; }
  if (!goal?.trim() || extra.length) return usage('aos run needs one nonblank goal. Quote goals containing spaces.');
  if (!values.repo?.trim()) return usage("--repo is required");
  if (values["run-as"] !== undefined && values["run-as"] !== "agent") return usage("--run-as accepts only agent");
  for (const flag of ["assistant", "model"] as const) {
    const value = values[flag];
    if (value !== undefined && (!value.trim() || value !== value.trim())) return usage(`--${flag} needs an id`);
  }

  const opts = { api: values.api, credential: values.credential };
  const print = (text: string) => deps.out(redactSecrets(stripVTControlCharacters(text)));
  let input: ReturnType<typeof createInterface> | undefined;
  let lines: ReturnType<ReturnType<typeof createInterface>[typeof Symbol.asyncIterator]> | undefined;
  async function ask(prompt: string) {
    lines ??= (input = createInterface({ input: deps.input, terminal: false, crlfDelay: Infinity }))[Symbol.asyncIterator]();
    print(prompt);
    const line = await lines.next();
    return line.done ? "" : line.value.trim().toLowerCase();
  }

  try {
    const writer = deps.connect("commands.write", opts);
    const starter = deps.connect("tasks.start", opts);
    const taskId = await createTask(writer, goal.trim(), values.repo, values["run-as"]);
    print(`Task ${taskId}`);
    const route = await routeTask(writer, taskId, values);
    // A route makes the initial assistant choice visible. Compose independently evaluates the
    // same inputs and its own chosen assistant is part of the digest we show and confirm.
    print(`Route: ${route.chosen ?? "no eligible assistant"} · ${route.ruleFired}`);
    const preview = await composeTask(writer, taskId, values);
    const digest = composedDigest(preview);
    print(previewText(preview, digest));
    if (!values.yes && await ask("Start this composition? [y/N]") !== "y") {
      print(`Task ${taskId} · CREATED. Start declined.`);
      return 0;
    }
    print(startText(await startTask(starter, taskId, values, digest)));

    let detached = false;
    const prompted = new Set<string>();
    await followTask(taskId, false, deps, opts, print, async state => {
      if (state.stage?.rule !== "awaiting-approval") return state.stage?.value === "needs-you";
      const approvals = await readApprovals(taskId, deps, opts);
      for (const approval of approvals) {
        const { requestId } = approval;
        if (prompted.has(requestId)) continue;
        prompted.add(requestId);
        print(`Approval required · ${approvalText(approval)}`);
        print([approvalCommand("approve", taskId, requestId, opts), approvalCommand("deny", taskId, requestId, opts)].join("\n"));
        let choice = await ask("Approve [y], deny [n], or detach [d, default]?");
        while (choice && !["y", "n", "d"].includes(choice)) {
          choice = await ask("Enter y, n, or d.");
        }
        if (!choice || choice === "d") {
          detached = true;
          print("Detached with the approval pending.");
          return true;
        }
        await answerApproval(writer, taskId, requestId, choice === "y");
      }
      return false;
    });

    const result = await readTaskStatus(taskId, deps, opts);
    print(resultText(result));
    if (detached) return 0;
    return result.state === "COMPLETED" && (!result.verdict || result.verdict.label === "passed") ? 0 : 1;
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    const drift = e instanceof PlaneError && ["route_changed", "composition_drift"].includes(e.reason ?? "");
    deps.err(redactSecrets(stripVTControlCharacters(`aos run: ${detail}${drift ? " Preview the existing task again before confirming a new digest." : ""}`)));
    return 1;
  } finally {
    input?.close();
  }
}
