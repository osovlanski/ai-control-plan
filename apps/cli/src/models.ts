import { parseArgs, stripVTControlCharacters } from "node:util";
import { redactSecrets, type ModelCatalogEntry } from "@agent-plane/core";
import type { ModelCatalogService } from "../../api/src/modules/model-catalog.js";
import { PlaneError, type ConnectOptions, type PlaneClient } from "./client.js";

interface ModelReadDeps {
  connect(capability: "models.read", options: ConnectOptions): PlaneClient;
  out(text: string): void;
  err(text: string): void;
}

interface ModelList {
  catalogRevision: string;
  models: ModelCatalogEntry[];
  refreshes: ReturnType<ModelCatalogService["refreshes"]>;
}

type ModelDetail = ModelCatalogEntry & { evidence: ReturnType<ModelCatalogService["evidenceFor"]> };

export const USAGE = `usage: aos models <command> [options]

  ls                      list catalog entries (GET /api/models)
  show <id>               inspect a provider:modelId, bare ID or alias (GET /api/models/:id)

Capability: models.read.
Options: --json, --api <origin>, --credential <path>, -h, --help
Exit codes: 0 ok, 1 failure (including missing or ambiguous model), 2 usage.`;

function modelLine(model: ModelCatalogEntry): string {
  return [model.modelKey, model.displayName?.value, model.status, model.freshness].filter(Boolean).join(" · ");
}

function modelText(model: ModelDetail): string {
  return [
    modelLine(model),
    `Catalog revision: ${model.catalogRevision}`,
    model.aliases.length && `Aliases: ${model.aliases.map(alias => alias.value).join(", ")}`,
    `Available via: ${model.availableVia.join(", ") || "none recorded"}`,
    `Context window: ${model.contextWindowTokens?.value ?? "unknown"}`,
    `Maximum output tokens: ${model.maxOutputTokens?.value ?? "unknown"}`,
    ...model.pricing.map(price =>
      `Price per million tokens: ${price.inputPerMtok} input / ${price.outputPerMtok} output ${price.currency} · ${price.freshness} · ${price.pricingVersion}`
      + (price.appliesTo ? ` · ${price.appliesTo.servingProvider}${price.appliesTo.accountKind ? `/${price.appliesTo.accountKind}` : ""}` : "")),
    `Evidence rows: ${model.evidence.length}`,
  ].filter(Boolean).join("\n");
}

export async function runModels(argv: string[], deps: ModelReadDeps): Promise<number> {
  const usage = (message?: string) => {
    deps.err(message ? `${message}\n\n${USAGE}` : USAGE);
    return 2;
  };
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: {
      json: { type: "boolean" }, api: { type: "string" }, credential: { type: "string" },
      help: { type: "boolean", short: "h" },
    } });
  } catch (error) { return usage(error instanceof Error ? error.message : String(error)); }
  const { values, positionals: [command, id, ...extra] } = parsed;
  if (values.help || command === "help") { deps.out(USAGE); return 0; }
  if (command === undefined) return usage();
  if (command !== "ls" && command !== "show") return usage(`Unknown command: ${command}`);
  if (command === "show" && !id?.trim()) return usage("aos models show requires a model ID");
  if (command === "ls" && id !== undefined) return usage("aos models ls takes no argument");
  if (extra.length) return usage(`Unexpected argument: ${extra[0]}`);

  const print = (data: unknown, format: () => string) =>
    deps.out(redactSecrets(values.json ? JSON.stringify(data, null, 2) : stripVTControlCharacters(format())));
  try {
    const client = deps.connect("models.read", { api: values.api, credential: values.credential });
    if (command === "ls") {
      const catalog = await client.request<ModelList>("GET", "/api/models");
      print(catalog, () => [
        `Catalog revision: ${catalog.catalogRevision}`,
        ...(catalog.models.length ? catalog.models.map(modelLine) : ["No models recorded."]),
      ].join("\n"));
    } else {
      const model = await client.request<ModelDetail>("GET", `/api/models/${encodeURIComponent(id!)}`);
      print(model, () => modelText(model));
    }
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const guidance = error instanceof PlaneError && error.status === 409
      ? " Use aos models ls to find a provider:modelId." : "";
    deps.err(redactSecrets(stripVTControlCharacters(`aos models ${command}: ${message}${guidance}`)));
    return 1;
  }
}
