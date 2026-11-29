import { parseArgs, stripVTControlCharacters } from "node:util";
import { MISSION_IDEA_STAGES, redactSecrets, type MissionIdea } from "@agent-plane/core";
import { PlaneError, type ConnectOptions, type PlaneClient } from "./client.js";

interface IdeasDeps {
  connect(capability: "commands.write", options: ConnectOptions): PlaneClient;
  out(text: string): void;
  err(text: string): void;
}

const PATH = "/api/mission-ideas";

export const USAGE = `usage: aos ideas <command> [options]

  ls [--stage <stage>]    list saved ideas, newest first
  show <id>               display a saved idea by its exact ID

Stages: ${MISSION_IDEA_STAGES.join(", ")}
Options: --json, --api <origin>, --credential <path>, -h, --help
Route: GET ${PATH} (requires an active workspace credential with commands.write).
Exit codes: 0 ok, 1 failure (including missing idea), 2 usage.`;

function parse(argv: string[]) {
  return parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      stage: { type: "string" },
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
  if (command !== "ls" && command !== "show") return usage(`Unknown command: ${command}`);
  if (command === "show" && !id) return usage("aos ideas show needs an idea ID");
  if (command === "ls" && id !== undefined) return usage("aos ideas ls takes no argument");
  if (extra.length) return usage(`Unexpected argument: ${extra[0]}`);
  if (values.stage !== undefined) {
    if (command !== "ls") return usage("--stage goes with: aos ideas ls");
    if (!MISSION_IDEA_STAGES.some(stage => stage === values.stage)) return usage(`Unknown stage: ${values.stage}`);
  }

  try {
    const client = deps.connect("commands.write", { api: values.api, credential: values.credential });
    const ideas = await client.request<MissionIdea[]>("GET", PATH);
    if (!Array.isArray(ideas)) throw new PlaneError(`GET ${PATH} did not answer with a list`);
    let output: string;
    if (command === "show") {
      const idea = ideas.find(row => row.id === id);
      if (!idea) throw new PlaneError(`No mission idea with ID ${JSON.stringify(id)}. Use aos ideas ls to list IDs.`);
      output = values.json ? JSON.stringify(idea, null, 2) : show(idea);
    } else {
      const list = values.stage === undefined ? ideas : ideas.filter(idea => idea.stage === values.stage);
      output = values.json ? JSON.stringify(list, null, 2)
        : list.length ? ["ID  STAGE  TITLE", ...list.map(idea => `${idea.id}  ${idea.stage}  ${idea.title.replace(/\s+/g, " ")}`)].join("\n")
        : "No matching mission ideas.";
    }
    deps.out(redactSecrets(stripVTControlCharacters(output)));
    return 0;
  } catch (err) {
    const message = err instanceof PlaneError && err.status === 404
      ? "This plane does not expose mission ideas. Check that it includes PR #278."
      : err instanceof Error ? err.message : String(err);
    deps.err(redactSecrets(stripVTControlCharacters(`aos ideas ${command}: ${message}`)));
    return 1;
  }
}
