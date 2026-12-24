import { parseArgs, stripVTControlCharacters } from "node:util";
import { redactSecrets, type ModelCatalogEntry, type ModelPriceProposal } from "@agent-plane/core";
import type { ModelCatalogService } from "../../api/src/modules/model-catalog.js";
import { PlaneError, type ConnectOptions, type PlaneClient } from "./client.js";

interface ModelReadDeps {
  connect(capability: "models.read" | "commands.write", options: ConnectOptions): PlaneClient;
  out(text: string): void;
  err(text: string): void;
}

interface ModelList {
  catalogRevision: string;
  models: ModelCatalogEntry[];
  refreshes: ReturnType<ModelCatalogService["refreshes"]>;
  priceProposals: ModelPriceProposal[];
}

type ModelDetail = ModelCatalogEntry & { evidence: ReturnType<ModelCatalogService["evidenceFor"]> };

export const USAGE = `usage: aos models <command> [options]

  ls                      list catalog entries (GET /api/models)
  show <id>               inspect a provider:modelId, bare ID or alias (GET /api/models/:id)
  prices                  list prices waiting for your approval (GET /api/models)
  approve <digest>...     enter those prices, all or none (POST /api/models/prices/approve).
                          Take the digest from "aos models prices"; its first 8 characters are enough.
  refresh                 look for new models, scores and prices now (POST /api/models/refresh)

Capability: models.read; approve and refresh use commands.write.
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

const DIGEST_PREFIX = 8;

function proposalText({ digest, modelKey, reason, price, current, note }: ModelPriceProposal): string {
  const cell = (label: string, from: number | undefined, to: number | undefined) =>
    `${label} ${current && from !== to ? `${from ?? "unknown"} -> ` : ""}${to ?? "unknown"}`;
  return [
    `${digest.slice(0, 12)}  ${modelKey}  ${reason}`,
    `  ${[
      cell("input", current?.inputPerMtok, price.inputPerMtok), cell("output", current?.outputPerMtok, price.outputPerMtok),
      cell("cache read", current?.cacheReadPerMtok, price.cacheReadPerMtok), cell("cache write", current?.cacheWritePerMtok, price.cacheWritePerMtok),
    ].join(" · ")} (${price.currency} per million tokens)`,
    note && `  saved as ${note}`,
  ].filter(Boolean).join("\n");
}

const proposalsText = (proposals: ModelPriceProposal[]) => proposals.length === 0
  ? "No prices are waiting for approval."
  : [...proposals.map(proposalText), ...new Set(proposals.map(p => `Read from ${p.sourceUrl} at ${p.readAt}`))].join("\n");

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
  const { values, positionals: [command, ...args] } = parsed;
  const [id, ...extra] = args;
  if (values.help || command === "help") { deps.out(USAGE); return 0; }
  if (command === undefined) return usage();
  if (!["ls", "show", "prices", "approve", "refresh"].includes(command)) return usage(`Unknown command: ${command}`);
  if (command === "approve" && (!args.length || args.some(arg => !/^[0-9a-f]{8,64}$/.test(arg)))) {
    return usage(`aos models approve takes digests from aos models prices, at least ${DIGEST_PREFIX} characters each`);
  }
  if (command === "show" && !id?.trim()) return usage("aos models show requires a model ID");
  if (!["show", "approve"].includes(command) && id !== undefined) return usage(`aos models ${command} takes no argument`);
  if (command === "show" && extra.length) return usage(`Unexpected argument: ${extra[0]}`);

  const print = (data: unknown, format: () => string) =>
    deps.out(redactSecrets(values.json ? JSON.stringify(data, null, 2) : stripVTControlCharacters(format())));
  try {
    const target = { api: values.api, credential: values.credential };
    if (command === "refresh") {
      const result = await deps.connect("commands.write", target)
        .request<{ attempts: Array<{ source: string; status: string; entries: number; detail?: string }> }>("POST", "/api/models/refresh");
      print(result, () => result.attempts.map(a => `${a.source} · ${a.status} · ${a.entries}${a.detail ? ` · ${a.detail}` : ""}`).join("\n"));
      return 0;
    }
    const client = deps.connect("models.read", target);
    if (command === "prices") {
      const { priceProposals } = await client.request<ModelList>("GET", "/api/models");
      print({ priceProposals }, () => proposalsText(priceProposals));
    } else if (command === "approve") {
      const { priceProposals } = await client.request<ModelList>("GET", "/api/models");
      const proposals = args.map(prefix => {
        const matches = priceProposals.filter(p => p.digest.startsWith(prefix));
        if (matches.length !== 1) throw new Error(`no waiting price has the digest ${prefix}. Run aos models prices again. Nothing was approved.`);
        return matches[0]!.digest;
      });
      const result = await deps.connect("commands.write", target)
        .request<{ approved: ModelPriceProposal[] }>("POST", "/api/models/prices/approve", { body: { proposals } });
      print(result, () => `Approved: ${result.approved.map(p => p.modelKey).join(", ")}`);
    } else if (command === "ls") {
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
    const guidance = error instanceof PlaneError && error.status === 409 && command === "show"
      ? " Use aos models ls to find a provider:modelId." : "";
    deps.err(redactSecrets(stripVTControlCharacters(`aos models ${command}: ${message}${guidance}`)));
    return 1;
  }
}
