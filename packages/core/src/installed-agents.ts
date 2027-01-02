/** Host review is independent of registry metadata and per-workspace asset pins. */
export interface ReviewedAgent {
  id: string;
  packageDigest: string;
  /** Only reviewed read and write_local tools. Never populated from a manifest. */
  tools: readonly string[];
  /** The part of `tools` that only reads: saved data, or public pages that the package's own code asks for. These calls skip the permission question. */
  readTools?: readonly string[];
  /**
   * The part of `tools` that saves and still skips the question, so that a scheduled run can end with nobody there.
   * itay answers for each one. It holds for this `packageDigest` only, and never in a read-only run.
   */
  unattendedWriteTools?: readonly string[];
  /** Claude Code's own tools that skip the question in a run that attaches this package. Same rule as `unattendedWriteTools`. */
  unattendedHostTools?: readonly string[];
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
}, {
  id: "career",
  packageDigest: "sha256:7807aa6dfbdbbacf2a04475119cc7e03eb1aa0e8f1fcd0c5af2132412ac49e2e",
  tools: ["career.profile", "career.list_companies", "career.known_jobs", "career.list_applications", "career.search_boards", "career.job_details", "career.save_profile", "career.save_companies", "career.save_application", "career.save_scan"],
  readTools: ["career.profile", "career.list_companies", "career.known_jobs", "career.list_applications", "career.search_boards", "career.job_details"],
  unattendedWriteTools: ["career.save_scan"],
  unattendedHostTools: ["WebSearch"],
}];

export function reviewedAgentForAsset(assetId: string): ReviewedAgent | undefined {
  return releases.find(agent => assetId === "installed.skill:" + agent.id || assetId === "installed." + agent.id + ".server");
}

/** Only these calls can run without an MCP approval relay. Never infer permission from a package manifest. */
export function codexCallableTools(release: ReviewedAgent | undefined, readOnly: boolean): readonly string[] {
  return [...release?.readTools ?? [], ...(readOnly ? [] : release?.unattendedWriteTools ?? [])];
}

export function installedSkillPath(agent: ReviewedAgent): string {
  return ".claude/skills/" + agent.id + "/SKILL.md";
}
