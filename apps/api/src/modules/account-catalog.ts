import type { AssistantConfig, ResolvedConfig } from "../config.js";
import type { Db } from "../db/index.js";
import { accountKey, DEFAULT_ACCOUNTS, type RunAsIdentity } from "./accounts.js";

export interface AccountCatalog {
  /** Operator-attested snapshot for the declared execution account and auth mode. */
  account: string;
  accountKind: "api" | "subscription";
  runAs: RunAsIdentity;
  observedAt: string;
  expiresAt: string;
  models: string[];
}

export function accountCatalogProblems(id: string, assistant: AssistantConfig): string[] {
  const catalog = assistant?.accountCatalog;
  if (catalog === undefined) return [];
  if (!catalog || assistant.provider !== "openai" ||
    typeof catalog.account !== "string" || !/^[a-z0-9-]{1,40}$/.test(catalog.account) ||
    !["api", "subscription"].includes(catalog.accountKind) || catalog.accountKind !== assistant.accountKind ||
    !["plane", "agent"].includes(catalog.runAs) ||
    typeof catalog.observedAt !== "string" || !Number.isFinite(Date.parse(catalog.observedAt)) ||
    typeof catalog.expiresAt !== "string" || !Number.isFinite(Date.parse(catalog.expiresAt)) || Date.parse(catalog.expiresAt) <= Date.parse(catalog.observedAt) ||
    !Array.isArray(catalog.models) || catalog.models.some(model => typeof model !== "string" || !model.trim() || model === "default")) {
    return [`assistants.${id}.accountCatalog must identify the Codex account, matching accountKind, runAs, observation and expiry timestamps, and explicit model IDs`];
  }
  return [];
}

export function freshAccountCatalog(config: ResolvedConfig, id: string, lane: RunAsIdentity, now: Date): AccountCatalog | undefined {
  const assistant = config.assistants[id];
  const catalog = assistant?.accountCatalog;
  if (!catalog || assistant.accountKind !== catalog.accountKind || lane !== catalog.runAs) return;
  if (accountKey(config.accounts ?? DEFAULT_ACCOUNTS, id, lane).key !== `account:${catalog.account}`) return;
  if (Date.parse(catalog.observedAt) <= now.getTime() && now.getTime() < Date.parse(catalog.expiresAt)) return catalog;
}

export const CATALOG_DENIAL = "e.type = 'error' AND json_extract(e.payload, '$.code') = 'model_not_in_accessible_catalog'";

export function hadCatalogDenial(db: Db, runId: string): boolean {
  return !!db.prepare(`SELECT 1 FROM events e WHERE e.run_id = ? AND ${CATALOG_DENIAL} LIMIT 1`).get(runId);
}

export function catalogDenials(db: Db, taskId: string): Array<{ assistant_id: string; model_requested: string | null }> {
  return db.prepare(`
    SELECT DISTINCT r.assistant_id, r.model_requested FROM runs r
    JOIN events e ON e.run_id = r.id
    WHERE r.task_id = ? AND ${CATALOG_DENIAL}
  `).all(taskId) as ReturnType<typeof catalogDenials>;
}

export function unavailableModel(catalog: AccountCatalog, model: string): string | undefined {
  if (catalog.models.includes(model)) return;
  return `Model ${model} is unavailable in the fresh ${catalog.accountKind} catalog for account ${catalog.account}. Select an available model or refresh the account catalog after checking the active login.`;
}
