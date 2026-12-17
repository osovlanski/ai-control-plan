import { parseArgs, stripVTControlCharacters } from "node:util";
import { redactSecrets } from "@agent-plane/core";
import { specRows } from "../../web/src/composition-format.js";
import { PlaneError } from "./client.js";
import { checkEstimate, estimateSummaryLines } from "./estimate.js";
import { compositionModelSelection, modelLines } from "./model-readout.js";
import { composedDigest, composeTask, createTask, routeTask, runtimeLimitText, runtimeMinutesToMs, startTask, startText } from "./task-actions.js";
import { driveAttachedTask, taskExitCode, withTaskInput, type TaskIo, type TaskObservation, type TaskConnectOptions, type TaskDeps } from "./task.js";

export const USAGE = `usage: aos run "<goal>" --repo <alias|path> [--run-as agent] [--assistant <id>] [--model <id>] [--max-runtime <minutes>] [--yes]

Creates a task, previews its route and composition, then asks before starting the reviewed digest.
--yes confirms the start. Tool approvals always require an explicit decision.
--repo accepts an mcp.repos alias or an allowlisted absolute path.
--model requests a model override and changes the composition digest.
--max-runtime tightens the per-run limit; time awaiting approval is not counted.
--api <origin> and --credential <path> select the local plane and credential.

Exit codes: 0 completed or declined/detached by the operator, 1 failure or blocked run, 2 usage.`;

function parse(argv: string[]) {
  return parseArgs({
    args: argv, allowPositionals: true,
    options: {
      repo: { type: "string" }, "run-as": { type: "string" }, assistant: { type: "string" },
      model: { type: "string" }, "max-runtime": { type: "string" }, yes: { type: "boolean" }, help: { type: "boolean", short: "h" },
      api: { type: "string" }, credential: { type: "string" },
    },
  });
}

type Composition = Awaited<ReturnType<typeof composeTask>>;

function compositionAssistant(preview: Composition): string | undefined {
  const model = preview.specDraft!.model.primary.id;
  const ref = preview.decision.stages.find(s => s.stage === "harness_model")?.chosen[0];
  return ref?.endsWith(`/${model}`) ? ref.slice(0, -model.length - 1) : ref;
}

function previewText(preview: Composition, digest: string, assistant?: string): string {
  const spec = preview.specDraft!;
  const rows = specRows(spec);
  const caps = rows.filter(row => row.label === "Token cap" || row.label === "Cost cap");
  const provisioning = spec.provisioning;
  return [
    `Assistant: ${assistant ?? "unavailable"}`,
    ...modelLines(compositionModelSelection(preview)),
    `Permission: ${spec.policy.permission}`,
    `Provisioning: ${provisioning.requested}${provisioning.achieved ? ` / ${provisioning.achieved}` : ""}`,
    ...caps.map(row => `${row.label}: ${row.value}`),
    runtimeLimitText(preview.maxRuntimeMs),
    `Digest: ${digest}`,
  ].join("\n");
}

export type GoalOptions = {
  repo: string;
  runAs?: string;
  assistant?: string;
  model?: string;
  maxRuntimeMs?: number;
  /** Skip the start confirmation (aos run --yes). Tool approvals are always asked. */
  yes?: boolean;
  /** Conversational shell: print eligible candidates and the advisory estimate, and accept `a <id>`. */
  conversational?: boolean;
};

export type GoalOutcome = { kind: "declined"; taskId: string } | TaskObservation;

function candidateLines(route: Awaited<ReturnType<typeof routeTask>>): string[] {
  return route.candidates.map(candidate =>
    `  ${candidate.assistantId}: ${candidate.passedFilters ? "eligible" : candidate.filterFailures.join(", ") || "ineligible"}`);
}

async function estimateLines(deps: TaskDeps, opts: TaskConnectOptions, taskId: string, assistant?: string): Promise<string[]> {
  const query = assistant ? `?${new URLSearchParams({ assistant })}` : "";
  try {
    const body = await deps.connect("routing.read", opts)
      .request<unknown>("GET", `/api/tasks/${encodeURIComponent(taskId)}/estimate${query}`);
    return estimateSummaryLines(checkEstimate(body, taskId));
  } catch (e) {
    return [`Estimate: unavailable (${e instanceof Error ? e.message : String(e)})`];
  }
}

/**
 * One goal from prompt to result: create the task, show its route and composition, ask before
 * starting the reviewed digest, follow its events with explicit tool approvals, then read the
 * result and verification. `aos run` and the conversational `aos shell` both drive this; every
 * write is a plane route under the credential's own capabilities.
 */
export async function driveGoal(goal: string, options: GoalOptions, deps: TaskDeps, opts: TaskConnectOptions, io: TaskIo): Promise<GoalOutcome> {
  const { print, ask } = io;
  const selection = { assistant: options.assistant, model: options.model, maxRuntimeMs: options.maxRuntimeMs };
  const writer = deps.connect("commands.write", opts);
  const starter = deps.connect("tasks.start", opts);
  const taskId = await createTask(writer, goal, options.repo, options.runAs);
  print(`Task ${taskId}`);

  const preview = async () => {
    const route = await routeTask(writer, taskId, selection);
    // A route makes the initial assistant choice visible. Compose independently evaluates the
    // same inputs and its own chosen assistant is part of the digest we show and confirm.
    print(`Route: ${route.chosen ?? "no eligible assistant"} · ${route.ruleFired}`);
    if (options.conversational && route.candidates.length) print(candidateLines(route).join("\n"));
    const composed = await composeTask(writer, taskId, selection);
    const digest = composedDigest(composed);
    const assistant = compositionAssistant(composed);
    print(previewText(composed, digest, assistant));
    if (options.conversational) print((await estimateLines(deps, opts, taskId, assistant)).join("\n"));
    return digest;
  };

  let digest: string | undefined = await preview();
  if (!options.yes) {
    const prompt = options.conversational
      ? "Start this composition? [y start, n keep it created, a <assistant> re-route]"
      : "Start this composition? [y/N]";
    while (!io.signal?.aborted) {
      const answer = (await ask(prompt))?.trim() ?? "";
      const reroute = options.conversational ? /^a\s+(\S+)$/i.exec(answer) : null;
      if (options.conversational && answer && !reroute && !/^[yn]$/i.test(answer)) {
        print("Enter y to start, n to keep the task created, or a <assistant> to re-route.");
        continue;
      }
      if (!reroute && answer.toLowerCase() === "y" && digest) break;
      if (!reroute && answer.toLowerCase() === "y") {
        print("No reviewed composition to start. Answer a <assistant> to re-route, or n.");
        continue;
      }
      if (!reroute) {
        digest = undefined;
        break;
      }
      selection.assistant = reroute[1];
      try { digest = await preview(); } catch (e) {
        digest = undefined;
        print(`Re-route to ${reroute[1]} failed: ${e instanceof Error ? e.message : String(e)}. Nothing was started.`);
      }
    }
  }
  if (!digest || io.signal?.aborted) {
    print(`Task ${taskId} · CREATED. Start declined.`);
    return { kind: "declined", taskId };
  }
  print(startText(await startTask(starter, taskId, selection, digest)));

  return driveAttachedTask(taskId, deps, opts, io);
}

export async function runGoal(argv: string[], deps: TaskDeps & { input: NodeJS.ReadableStream }): Promise<number> {
  const usage = (message: string) => { deps.err(`${message}\n\n${USAGE}`); return 2; };
  let parsed: ReturnType<typeof parse>;
  try { parsed = parse(argv); } catch (e) { return usage(e instanceof Error ? e.message : String(e)); }
  const { values, positionals: [goal, ...extra] } = parsed;
  if (values.help) { deps.out(USAGE); return 0; }
  if (!goal?.trim() || extra.length) return usage('aos run needs one nonblank goal. Quote goals containing spaces.');
  const repo = values.repo;
  if (!repo?.trim()) return usage("--repo is required");
  if (values["run-as"] !== undefined && values["run-as"] !== "agent") return usage("--run-as accepts only agent");
  for (const flag of ["assistant", "model"] as const) {
    const value = values[flag];
    if (value !== undefined && (!value.trim() || value !== value.trim())) return usage(`--${flag} needs an id`);
  }
  const runtime = values["max-runtime"];
  const maxRuntimeMs = runtime === undefined ? undefined : runtimeMinutesToMs(runtime);
  if (runtime !== undefined && maxRuntimeMs === undefined) return usage("--max-runtime needs a positive number of minutes");

  const opts = { api: values.api, credential: values.credential };
  try {
    return await withTaskInput(deps, async io => taskExitCode(await driveGoal(goal.trim(), {
      repo, runAs: values["run-as"], assistant: values.assistant, model: values.model, maxRuntimeMs, yes: values.yes,
    }, deps, opts, io)));
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    const drift = e instanceof PlaneError && ["route_changed", "composition_drift"].includes(e.reason ?? "");
    deps.err(redactSecrets(stripVTControlCharacters(`aos run: ${detail}${drift ? " Preview the existing task again before confirming a new digest." : ""}`)));
    return 1;
  }
}
