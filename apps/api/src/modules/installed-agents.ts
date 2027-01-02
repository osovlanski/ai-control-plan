import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { AdmissionBlocked } from "./task-admission.js";
import { codexCallableTools, assetSurfaceProblem, reviewedAgentForAsset, type Harness, type RegistryAsset, type Schedule, type ScheduleInput } from "@agent-plane/core";

interface Manifest {
  id: string;
  name: string;
  version: string;
  intentTags: string[];
  schedules: { cron: string; prompt: string }[];
  tools: { name: string; effect: string }[];
  askFirst: string[];
  secretRefs: { type: string; name: string }[];
}
interface Pair { skillId: string; serverId: string; manifest: Manifest; packageDigest: string }
const validate = new Ajv2020({ strict: false }).compile<Manifest>(
  JSON.parse(readFileSync(new URL("../../../../contracts/installed-agent/v1/agent-manifest.schema.json", import.meta.url), "utf8")),
);

const DIGEST = /^sha256:[a-f0-9]{64}$/;

function soundTools(manifest: Manifest) {
  const names = new Set(manifest.tools.map(t => t.name));
  return names.size === manifest.tools.length && manifest.tools.every(t => t.name.startsWith(manifest.id + ".")) &&
    manifest.askFirst.every(name => names.has(name));
}

// Reject incomplete, mismatched and unreviewed metadata without losing ordinary v1 assets.
export function installedPairs(assets: readonly RegistryAsset[]) {
  const pairs = new Map<string, Pair>();
  const byId = new Map(assets.map(a => [a.id, a]));
  for (const skill of assets) {
    const pair = skill.installedAgent as Pair | undefined;
    if (skill.nativeKind !== "installed-agent" || skill.kind !== "skill" || !pair || !validate(pair.manifest)) continue;
    const { manifest, packageDigest, skillId, serverId } = pair;
    const server = byId.get(serverId);
    if (skillId !== skill.id || skillId !== "installed.skill:" + manifest.id ||
        serverId !== "installed." + manifest.id + ".server" || server?.kind !== "mcp_server" ||
        server.nativeKind !== "installed-agent" || !DIGEST.test(packageDigest) ||
        server.mcp?.args?.at(-1) !== packageDigest ||
        JSON.stringify(server.installedAgent) !== JSON.stringify(pair)) continue;
    if (!soundTools(manifest)) continue;
    pairs.set(skillId, pair);
    pairs.set(serverId, pair);
  }
  return pairs;
}

function needsApproval(manifest: Manifest) {
  return !!manifest.askFirst.length || manifest.tools.some(t => !["read","write_local"].includes(t.effect));
}

const effectsOf = (manifest: Manifest) => [...new Set(manifest.tools.map(tool => tool.effect))].sort();

export function installedAppCards(assets: readonly RegistryAsset[], allowlist: readonly { id: string; digest: string }[], harnesses: readonly Harness[]) {
  const byId = new Map(assets.map(asset => [asset.id, asset]));
  return [...new Set(installedPairs(assets).values())].map(({ manifest, skillId, serverId, packageDigest }) => {
    const skill = byId.get(skillId)!;
    const server = byId.get(serverId)!;
    const { id, name, version, tools } = manifest;
    return {
      id, name, version, packageDigest,
      enabled: skill.enabled && server.enabled,
      pinned: [skill, server].every(asset => allowlist.some(pin => pin.id === asset.id && pin.digest === asset.digest)),
      runtimes: harnesses.filter(harness => !assetSurfaceProblem(skill, harness) && !assetSurfaceProblem(server, harness) &&
        (harness !== "codex" || (reviewedAgentForAsset(skillId)?.packageDigest === packageDigest &&
          codexCallableTools(reviewedAgentForAsset(skillId), false).length > 0 && !needsApproval(manifest) && !Object.keys(server.mcp?.env ?? {}).length))),
      toolCount: tools.length,
      effects: effectsOf(manifest),
    };
  });
}

export interface AvailableApp {
  id: string; name: string; version: string; packageDigest: string; toolCount: number; effects: string[];
  /** Secrets it needs, by name. Their values stay on the server. */
  secrets: Manifest["secretRefs"];
  /** Schedules it adds. They start paused. */
  schedules: number;
  /** An older version of it is installed. */
  update: boolean;
}

/** The apps Cockpit holds and has not installed, or holds in a newer version. An entry this plane cannot vouch for is left out. */
export function availableApps(body: unknown): AvailableApp[] {
  if (!Array.isArray(body)) return [];
  return body.flatMap((entry: { manifest?: unknown; digest?: unknown; enabled?: unknown; installedDigest?: unknown } | null) => {
    const manifest = entry?.manifest;
    if (!validate(manifest) || !soundTools(manifest) || typeof entry?.digest !== "string" || !DIGEST.test(entry.digest) || typeof entry.enabled === "boolean") return [];
    return [{ id: manifest.id, name: manifest.name, version: manifest.version, packageDigest: entry.digest, toolCount: manifest.tools.length,
      effects: effectsOf(manifest), secrets: manifest.secretRefs, schedules: manifest.schedules.length, update: typeof entry.installedDigest === "string" }];
  });
}

export function installedAsset(a: RegistryAsset, pairs: Map<string, Pair>, fresh: boolean) {
  if (a.nativeKind !== "installed-agent" && !a.id.startsWith("installed.")) return {};
  const pair = pairs.get(a.id);
  if (!fresh || !pair) return { enabled: false };
  const {manifest, skillId, serverId, packageDigest} = pair;
  return {
    tags: manifest.intentTags,
    installed: { skillId, serverId, packageDigest, id: manifest.id,
      needsApproval: needsApproval(manifest) },
  };
}

interface Schedules {
  list(): Schedule[];
  create(input: ScheduleInput): Schedule;
  update(id: string, patch: Partial<ScheduleInput>): Schedule;
}

// Never let untrusted cron text start work. Create once, paused for owner review.
// The marker binds a schedule to the package revision. User schedules are untouched.
// The cron is read in `timezone`, the workspace's own zone: 08:30 in a manifest is 08:30 for the owner, summer and winter.
// A new schedule is new demand, so a guarded plane proves its ticket in `create`. Turning one off is always allowed.
export function reconcileAgentSchedules(assets: RegistryAsset[], schedules: Schedules,
  pins: readonly {id: string; digest: string}[], timezone: string, create: (work: () => unknown) => unknown = work => work()) {
  const prefix = "Installed agent schedule ";
  const existing = schedules.list().filter(s => s.intent.constraints?.[0]?.startsWith(prefix));
  const wanted = new Set<string>();
  for (const pair of new Set(installedPairs(assets).values())) {
    if (![pair.skillId, pair.serverId].every(id => assets.some(a => a.enabled && a.id === id &&
      pins.some(p => p.id === id && p.digest === a.digest)))) continue;
    for (const [index, entry] of pair.manifest.schedules.entries()) {
      const marker = prefix + pair.manifest.id + " " + pair.packageDigest + " " + index;
      wanted.add(marker);
      if (!existing.some(s => s.intent.constraints?.[0] === marker)) {
        try { create(() => schedules.create({goal:entry.prompt, cron:entry.cron, timezone, constraints:[marker], enabled:false})); }
        catch (err) { if (!(err instanceof AdmissionBlocked)) throw err; } // the next daily sync creates it
      }
    }
  }
  for (const s of existing) {
    if (s.enabled && !wanted.has(s.intent.constraints![0]!)) schedules.update(s.scheduleId, {enabled:false});
  }
}
