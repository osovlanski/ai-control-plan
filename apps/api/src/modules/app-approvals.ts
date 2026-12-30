import type { RegistryAsset } from "@agent-plane/core";
import type { Db } from "../db/index.js";
import { installedPairs } from "./installed-agents.js";

export interface AssetPin { id: string; digest: string }

/**
 * The assets missions may use without asking: the settings file's list, and the newest approval of each app. An approval
 * names one version by its digest, so a new version of the same app waits for a new approval.
 */
export class AppApprovals {
  constructor(private readonly db: Db, private readonly configured: () => readonly AssetPin[], private readonly now: () => Date) {}

  pins(): AssetPin[] {
    const rows = this.db.prepare(`SELECT skill_id, skill_digest, server_id, server_digest FROM app_approvals
      WHERE id IN (SELECT MAX(id) FROM app_approvals GROUP BY app_id)`).all() as Array<Record<"skill_id" | "skill_digest" | "server_id" | "server_digest", string>>;
    const all = [...this.configured(), ...rows.flatMap((r) => [{ id: r.skill_id, digest: r.skill_digest }, { id: r.server_id, digest: r.server_digest }])];
    return all.filter((pin, i) => all.findIndex((p) => p.id === pin.id && p.digest === pin.digest) === i).map(({ id, digest }) => ({ id, digest }));
  }

  /** False when the registry does not hold exactly this package: then nothing is written. */
  approve(assets: readonly RegistryAsset[], appId: string, packageDigest: string, by: string): boolean {
    const pair = installedPairs(assets).get(`installed.skill:${appId}`);
    if (!pair || pair.packageDigest !== packageDigest) return false;
    const digestOf = (id: string) => assets.find((a) => a.id === id)!.digest;
    this.db.prepare(`INSERT INTO app_approvals (app_id, version, package_digest, skill_id, skill_digest, server_id, server_digest, approved_at, approved_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(appId, pair.manifest.version, packageDigest, pair.skillId, digestOf(pair.skillId), pair.serverId, digestOf(pair.serverId),
      this.now().toISOString(), by);
    return true;
  }
}
