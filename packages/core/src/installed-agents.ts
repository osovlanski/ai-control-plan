/** Host review is independent of registry metadata and per-workspace asset pins. */
export interface ReviewedAgent {
  id: string;
  packageDigest: string;
  /** Only reviewed read and write_local tools. Never populated from a manifest. */
  tools: readonly string[];
  /** The part of `tools` that only reads saved data. These calls, and no others, skip the permission question. */
  readTools?: readonly string[];
  continuesProject?: boolean;
}

const releases: readonly ReviewedAgent[] = [{
  id: "diy",
  packageDigest: "sha256:a4c63cff32a6308139514e41ed67ca9ecb4d15d1374bc6fa3f0c4dd01d2c7ec2",
  tools: ["diy.plan_project", "diy.list_materials", "diy.estimate_cost", "diy.save_project", "diy.list_projects", "diy.update_status"],
  continuesProject: true,
}, {
  id: "zuzim",
  packageDigest: "sha256:f035cc89cbbd280dfc7ce757cceb7a16ed7a80acaf6fea25346c6426979178ca",
  tools: ["zuzim.spending_summary", "zuzim.cash_flow", "zuzim.portfolio", "zuzim.market_snapshot", "zuzim.news", "zuzim.brief_data",
    "zuzim.import_statement", "zuzim.import_holdings", "zuzim.save_brief"],
  readTools: ["zuzim.spending_summary", "zuzim.cash_flow", "zuzim.portfolio", "zuzim.market_snapshot", "zuzim.news", "zuzim.brief_data"],
}];

export function reviewedAgentForAsset(assetId: string): ReviewedAgent | undefined {
  return releases.find(agent => assetId === "installed.skill:" + agent.id || assetId === "installed." + agent.id + ".server");
}

export function installedSkillPath(agent: ReviewedAgent): string {
  return ".claude/skills/" + agent.id + "/SKILL.md";
}
