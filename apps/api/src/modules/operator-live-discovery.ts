import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import {
  isClaudeInventorySelector, isOperatorTarget, jcs, redactText, sameOperatorTarget, type OperatorObservation,
} from "@agent-plane/core";
import { discoverOperatorModels } from "./operator-model-discovery.js";

const dayMs = 86_400_000;
const knownEfforts = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"];
const codexSelector = /^(?:gpt-\d+(?:\.\d+)?|o\d+|codex)(?:-[a-z0-9]{1,16}){0,5}$/;
export class InventoryError extends Error {}

function check(ok: unknown, message = "Invalid inventory"): asserts ok {
  if (!ok) throw new InventoryError(message);
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// Paths come only from the operator. Never follow links or copy parser errors to output.
function readJson(dir: string, name: "operator-inventory.json" | "models_cache.json", limit: number): unknown {
  try {
    const fd = openSync(join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      check(stat.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size <= limit);
      const bytes = Buffer.alloc(stat.size + 1);
      check(readSync(fd, bytes) === stat.size);
      return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, stat.size)));
    } finally {
      closeSync(fd);
    }
  } catch {
    throw new InventoryError(`Missing, unsafe or unreadable ${name}`);
  }
}

function freshness(value: unknown, nowMs: number) {
  // Codex cache timestamps can carry fractional seconds beyond millisecond precision.
  const match = typeof value === "string" && /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?(?:Z|\+00:00)$/.exec(value);
  check(match, "Missing or invalid source timestamp");
  const observedAt = `${match[1]}.${(match[2] ?? "").padEnd(3, "0").slice(0, 3)}Z`;
  const ms = Date.parse(observedAt);
  check(Number.isFinite(ms) && new Date(ms).toISOString() === observedAt, "Invalid source timestamp");
  check(ms <= nowMs && nowMs < ms + dayMs, "Stale or future inventory");
  return { observedAt, expiresAt: new Date(ms + dayMs).toISOString() };
}

function inventoryRows() {
  return {
    rows: new Map<string, string[]>(),
    defaults: new Map<string, string>(),
    skipped: { unknownVisibility: 0, unknownSelector: 0 },
  };
}

function codexRows(home: string, nowMs: number, runtimeRevision: string) {
  const cache = readJson(home, "models_cache.json", 16 * 1024 * 1024);
  check(object(cache) && Array.isArray(cache.models), "Invalid Codex cache");
  check(!Object.hasOwn(cache, "client_version") || cache.client_version === runtimeRevision,
    "Codex cache runtime revision mismatch");
  const times = freshness(cache.fetched_at, nowMs);
  const { rows, defaults, skipped } = inventoryRows();
  for (const model of cache.models) {
    check(object(model), "Invalid Codex model");
    if (model.visibility === "hide" || model.visibility === "none") continue;
    check(typeof model.visibility === "string", "Invalid Codex visibility");
    if (model.visibility !== "list") { skipped.unknownVisibility++; continue; }
    check(typeof model.slug === "string", "Invalid Codex selector");
    if (!codexSelector.test(model.slug)) { skipped.unknownSelector++; continue; }
    const levels = model.supported_reasoning_levels === undefined ? [] : model.supported_reasoning_levels;
    check(Array.isArray(levels) && levels.every(level => object(level) && typeof level.effort === "string"),
      "Invalid Codex effort metadata");
    const efforts = knownEfforts.filter(effort => levels.some(level => level.effort === effort));
    const prior = rows.get(model.slug);
    const suggested = efforts.find(effort => effort === model.default_reasoning_level);
    check(!prior || (jcs(prior) === jcs(efforts) && defaults.get(model.slug) === suggested),
      "Conflicting Codex model entries");
    if (suggested) defaults.set(model.slug, suggested);
    rows.set(model.slug, efforts);
  }
  return { rows, times, defaults, skipped };
}

function claudeRows(config: Record<string, unknown>, nowMs: number) {
  const times = freshness(config.observedAt, nowMs);
  check(Array.isArray(config.selectors), "Missing Claude selectors");
  const { rows, defaults, skipped } = inventoryRows();
  for (const selector of config.selectors) {
    check(typeof selector === "string", "Invalid Claude selector");
    if (!isClaudeInventorySelector(selector)) { skipped.unknownSelector++; continue; }
    rows.set(selector, []);
  }
  return { rows, times, defaults, skipped };
}

/** Read one explicitly declared scope. No identity lookup or positive evidence import. */
export function discoverLocalModels(directory: string, codexHome?: string, nowMs = Date.now()) {
  const config = readJson(directory, "operator-inventory.json", 256 * 1024);
  check(object(config) && object(config.scope) && !Object.hasOwn(config.scope, "selector"));
  const scope = { ...config.scope, selector: "inventory" };
  check(isOperatorTarget(scope) && redactText(jcs(scope)) === jcs(scope), "Invalid inventory scope");
  const { provider } = scope;
  const codex = provider === "openai";
  check(codex || provider === "anthropic", "Unsupported inventory provider");
  check(codex ? !!codexHome : codexHome === undefined, "Supply a cache directory only for Codex");
  const { previous } = config;
  check(Object.keys(config).length === (codex ? 2 : 4) && Array.isArray(previous));
  const recognized = codex ? (value: string) => codexSelector.test(value) : isClaudeInventorySelector;
  check(previous.every(target => isOperatorTarget(target) && recognized(target.selector) &&
    sameOperatorTarget(target, { ...scope, selector: target.selector })), "Previous inventory scope mismatch");

  const { rows, times, defaults, skipped } = codex
    ? codexRows(codexHome!, nowMs, scope.runtimeRevision) : claudeRows(config, nowMs);
  // A broken feed must never turn a previous inventory into mass removals.
  check(rows.size > 0, "Empty inventory");
  const source = codex ? "cli-cache" : "manifest";
  const advertisements = [...rows.keys()].sort().map((selector): OperatorObservation => {
    const target = { ...scope, selector };
    const supportedEfforts = rows.get(selector)!;
    const evidenceId = createHash("sha256").update(jcs([source, target, times, supportedEfforts])).digest("hex");
    return {
      version: 1, target, evidenceId, source, ...times, access: "unknown", launch: "unknown", blockers: [],
      supportedEfforts, effortSource: supportedEfforts.length ? "advertised" : "unknown",
    };
  });
  const batch = {
    asOf: new Date(nowMs).toISOString(), previous, fixtures: [{ provider, advertisements }], observations: [],
  };
  const advertisedDefaults = advertisements.flatMap(({ target }) => {
    const effort = defaults.get(target.selector);
    return effort ? [{ target, effort }] : [];
  });
  const report = discoverOperatorModels(batch);
  // A partial scan can explain recognized rows but must not advance the baseline or feed the lab.
  if (skipped.unknownSelector || skipped.unknownVisibility) {
    return { complete: false, skipped, advertisedDefaults, report: { ...report, removed: [] }, batch: null };
  }
  return { complete: true, skipped, advertisedDefaults, report, batch };
}
