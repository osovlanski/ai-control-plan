import { randomUUID } from "node:crypto";
import { parseArgs, stripVTControlCharacters } from "node:util";
import { MISSION_IDEA_STAGES, filterMissionIdeas, previewMissionIdea, redactSecrets, type MissionIdea, type MissionIdeaDraft, type MissionIdeaTaskLink, type SaveMissionIdea } from "@agent-plane/core";
import { PlaneError, type ConnectOptions, type PlaneClient } from "./client.js";
import { taskRepository } from "./task-repo.js";

interface IdeasDeps {
  connect(capability: "commands.write", options: ConnectOptions): PlaneClient;
  out(text: string): void;
  err(text: string): void;
}

const PATH = "/api/mission-ideas";
const TASK_LINKS_PATH = `${PATH}/task-links`;

export const USAGE = `usage: aos ideas <command> [options]

  ls [--stage <stage>] [--search <text>]  list saved ideas, newest first
  show <id>               display a saved idea by its exact ID
  tasks <idea-id> [--json]  list linked tasks and their recorded idea revisions
  create-task <idea-id> --repo <alias-or-path> [--json] [--idempotency-key <key>]
                          create an unstarted task from a ready idea
  preview <id>            preview a mission from a saved idea without creating it
  add --title <text> --goal <text> [draft options]
  edit <id> [--revision <n>] [draft options]

Draft options: --title, --goal, --stage, --success, --question, --reference-url.
Edit preserves omitted fields. Pass an empty string to clear an optional field.
Use --revision from a prior show to reject changes made since that read.
Add defaults to stage idea. Pass --id <v4-uuid> to replay an add with the same ID.

Stages: ${MISSION_IDEA_STAGES.join(", ")}
Options: --json, --api <origin>, --credential <path>, -h, --help
Routes: GET ${PATH}, PUT ${PATH}/:id (both require commands.write).
GET ${TASK_LINKS_PATH} requires commands.write and tasks.read.
The commands.write credential also authorizes POST /api/tasks.
Create-task requires an mcp.repos alias or allowlisted absolute path via --repo.
Create-task generates a key unless you pass --idempotency-key. For an ambiguous
failure, retry with the same key and repository on the same plane and credential. A changed
idea revision conflicts if the original request committed. The plane retains
keys for seven days.
Exit codes: 0 ok, 1 failure (including missing idea), 2 usage.`;

function parse(argv: string[]) {
  return parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      stage: { type: "string" },
      search: { type: "string" },
      title: { type: "string" },
      goal: { type: "string" },
      success: { type: "string" },
      question: { type: "string" },
      "reference-url": { type: "string" },
      revision: { type: "string" },
      id: { type: "string" },
      "idempotency-key": { type: "string" },
      repo: { type: "string" },
      json: { type: "boolean" },
      api: { type: "string" },
      credential: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
}

function show(idea: MissionIdea): string {
  return [
    `${idea.title}  (${idea.id})`,
    `Stage: ${idea.stage} · Revision: ${idea.revision} · Updated: ${idea.updatedAt}`,
    `Goal: ${idea.goal}`,
    idea.success && `What success looks like: ${idea.success}`,
    idea.question && `Open question: ${idea.question}`,
    idea.referenceUrl && `Reference: ${idea.referenceUrl}`,
  ].filter(Boolean).join("\n");
}

export async function runIdeas(argv: string[], deps: IdeasDeps): Promise<number> {
  const usage = (message?: string) => {
    deps.err(message ? `${message}\n\n${USAGE}` : USAGE);
    return 2;
  };
  let parsed: ReturnType<typeof parse>;
  try { parsed = parse(argv); } catch (err) {
    return usage(err instanceof Error ? err.message : String(err));
  }
  const { values, positionals: [command, id, ...extra] } = parsed;
  if (values.help || command === "help") { deps.out(USAGE); return 0; }
  if (!command) return usage();
  const creatingTask = command === "create-task";
  if (!creatingTask && command !== "ls" && command !== "show" && command !== "tasks" && command !== "preview" && command !== "add" && command !== "edit") return usage(`Unknown command: ${command}`);
  const writing = command === "add" || command === "edit";
  const needsId = creatingTask || command === "show" || command === "tasks" || command === "preview" || command === "edit";
  if (needsId && !id) return usage(`aos ideas ${command} needs an idea ID`);
  if (!needsId && id !== undefined) return usage(`aos ideas ${command} takes no positional argument`);
  if (extra.length) return usage(`Unexpected argument: ${extra[0]}`);
  const stage = MISSION_IDEA_STAGES.find(candidate => candidate === values.stage);
  if (values.stage !== undefined && !stage) return usage(`Unknown stage: ${values.stage}`);
  if (stage && !writing && command !== "ls") return usage("--stage goes with ls, add or edit");

  if (values.search !== undefined && command !== "ls") return usage("--search goes with ls");

  const fields: Partial<MissionIdeaDraft> = {
    title: values.title, goal: values.goal, success: values.success, question: values.question,
    referenceUrl: values["reference-url"], stage,
  };
  const hasFields = Object.values(fields).some(value => value !== undefined);
  if (!writing && [values.title, values.goal, values.success, values.question, values["reference-url"]].some(value => value !== undefined)) {
    return usage("Draft fields go with add or edit");
  }
  if (command === "add" && (!fields.title?.trim() || !fields.goal?.trim())) return usage("Add requires a title and goal");
  if (command === "edit" && !hasFields) return usage("Edit requires at least one draft option");
  if (writing && (fields.title?.trim() === "" || fields.goal?.trim() === "")) return usage("Title and goal must be nonblank");
  if (values.id !== undefined && (command !== "add" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(values.id))) {
    return usage("--id accepts a lowercase v4 UUID and goes with add");
  }
  const suppliedKey = values["idempotency-key"];
  if (suppliedKey !== undefined && (!creatingTask || !/^[A-Za-z0-9._:-]{16,128}$/.test(suppliedKey))) {
    return usage("--idempotency-key goes with create-task and accepts 16–128 letters, digits or ._:-");
  }
  const repo = values.repo;
  if (creatingTask && !repo?.trim()) {
    return usage("aos ideas create-task requires --repo <mcp.repos alias or allowlisted absolute path>");
  }
  if (repo !== undefined && !creatingTask) return usage("--repo goes with ideas create-task");
  const revision = values.revision === undefined ? undefined : Number(values.revision);
  if (revision !== undefined && (command !== "edit" || !/^[1-9]\d*$/.test(values.revision!) || !Number.isSafeInteger(revision) || revision >= Number.MAX_SAFE_INTEGER)) {
    return usage("--revision accepts a positive revision number and goes with edit");
  }

  const printIdea = (idea: MissionIdea) => deps.out(redactSecrets(values.json ? JSON.stringify(idea, null, 2) : stripVTControlCharacters(show(idea))));
  let createId: string | undefined;
  let taskKey: string | undefined;

  try {
    const client = deps.connect("commands.write", { api: values.api, credential: values.credential });
    if (command === "add") {
      createId = values.id ?? randomUUID();
      const body: SaveMissionIdea = {
        title: fields.title!, goal: fields.goal!, success: fields.success ?? "", question: fields.question ?? "",
        referenceUrl: fields.referenceUrl ?? "", stage: stage ?? "idea", expectedRevision: 0,
      };
      printIdea(await client.request<MissionIdea>("PUT", `${PATH}/${createId}`, { body }));
      return 0;
    }

    if (command === "tasks") {
      const links = await client.request<MissionIdeaTaskLink[]>("GET", TASK_LINKS_PATH);
      if (!Array.isArray(links)) throw new PlaneError(`GET ${TASK_LINKS_PATH} did not answer with a list`);
      const records = links.filter(link => link.ideaId === id)
        .map(({ taskId, goal, ideaId, revision }) => ({ taskId, goal, ideaId, revision }));
      const output = values.json ? JSON.stringify(records, null, 2) : records.length
        ? records.map(({ taskId, goal, revision }) => `${taskId} · Revision ${revision} · ${goal.replace(/\s+/g, " ")}`).join("\n")
        : `No linked tasks for idea ${JSON.stringify(id)}.`;
      deps.out(redactSecrets(stripVTControlCharacters(output)));
      return 0;
    }

    const ideas = await client.request<MissionIdea[]>("GET", PATH);
    if (!Array.isArray(ideas)) throw new PlaneError(`GET ${PATH} did not answer with a list`);
    let output: string;
    if (needsId) {
      const idea = ideas.find(row => row.id === id);
      if (!idea) throw new PlaneError(`No mission idea with ID ${JSON.stringify(id)}. Use aos ideas ls to list IDs.`);
      if (creatingTask) {
        const preview = previewMissionIdea(idea);
        if (preview.stage !== "ready_to_plan") {
          throw new PlaneError(`Idea ${JSON.stringify(id)} is ${preview.stage}. Create-task requires ready_to_plan.`);
        }
        // Match the Shell draft and its one-constraint-per-line submission.
        const constraints = [
          preview.success && `What success looks like: ${preview.success}`,
          preview.question && `Open question: ${preview.question}`,
          preview.referenceUrl && `Reference: ${preview.referenceUrl}`,
        ].filter(Boolean).join("\n").split("\n").map(line => line.trim()).filter(Boolean);
        taskKey = suppliedKey ?? randomUUID();
        const created = await client.request<{ taskId?: unknown } | null>("POST", "/api/tasks", {
          body: {
            goal: preview.goal,
            constraints,
            profile: "auto",
            sourceIdea: { ideaId: preview.ideaId, revision: preview.revision },
            idempotencyKey: taskKey,
            ...taskRepository(repo),
          },
        });
        if (typeof created?.taskId !== "string" || !created.taskId.trim()) {
          throw new PlaneError("POST /api/tasks did not answer with a task ID");
        }
        const output = values.json ? JSON.stringify({ taskId: created.taskId }, null, 2) : created.taskId;
        deps.out(redactSecrets(stripVTControlCharacters(output)));
        return 0;
      }
      if (command === "edit") {
        if (revision !== undefined && revision !== idea.revision) throw new PlaneError("The idea changed. Read it again before editing.", 409);
        const body: SaveMissionIdea = {
          title: fields.title ?? idea.title, goal: fields.goal ?? idea.goal, success: fields.success ?? idea.success,
          question: fields.question ?? idea.question, referenceUrl: fields.referenceUrl ?? idea.referenceUrl,
          stage: stage ?? idea.stage, expectedRevision: idea.revision,
        };
        printIdea(await client.request<MissionIdea>("PUT", `${PATH}/${encodeURIComponent(idea.id)}`, { body }));
        return 0;
      }
      if (command === "preview") {
        const preview = previewMissionIdea(idea);
        output = values.json ? JSON.stringify(preview, null, 2) : [
          `Mission preview: ${preview.title}`,
          `Idea ${preview.ideaId} · Revision ${preview.revision} · Stage ${preview.stage}`,
          `Goal: ${preview.goal}`,
          `What success looks like: ${preview.success ?? "Missing"}`,
          preview.question && `Open question: ${preview.question}`,
          preview.referenceUrl && `Reference: ${preview.referenceUrl}`,
        ].filter(Boolean).join("\n");
      } else {
        output = values.json ? JSON.stringify(idea, null, 2) : show(idea);
      }
    } else {
      const list = filterMissionIdeas(ideas, { stage, query: values.search });
      output = values.json ? JSON.stringify(list, null, 2)
        : list.length ? ["ID  STAGE  TITLE", ...list.map(idea => `${idea.id}  ${idea.stage}  ${idea.title.replace(/\s+/g, " ")}`)].join("\n")
        : "No matching mission ideas.";
    }
    deps.out(redactSecrets(stripVTControlCharacters(output)));
    return 0;
  } catch (err) {
    const message = !taskKey && err instanceof PlaneError && err.status === 404
      ? command === "tasks"
        ? "This plane does not expose mission idea task links. Check that it includes PR #290."
        : "This plane does not expose mission ideas. Check that it includes PR #278."
      : err instanceof Error ? err.message : String(err);
    const detail = err instanceof PlaneError && err.status === 409 && writing
      ? command === "edit" ? "The idea changed. Read it again with aos ideas show before editing." : "That idea ID is already in use with different content."
      : message;
    const retry = createId && err instanceof PlaneError && err.status === undefined
      ? ` Retry with the same arguments and --id ${createId}.` : "";
    const status = err instanceof PlaneError ? err.status : undefined;
    const taskRetry = taskKey && (status === undefined || status < 300 || status >= 500 || status === 409)
      ? ` To retry, use --idempotency-key ${taskKey} with the same idea, repository, plane and credential. If input changed, check aos ideas tasks before creating again.`
      : "";
    deps.err(redactSecrets(stripVTControlCharacters(`aos ideas ${command}: ${detail}${retry}${taskRetry}`)));
    return 1;
  }
}
