import type { MissionFollow, MissionFollowReason } from "../api.js";

export const POINTS = ["Opened", "Checks", "Fixing", "Your turn", "Merged"] as const;
export type PointState = "past" | "now" | "bad" | "next";
export interface FollowRead {
  points: PointState[];
  /** One sentence: what happens now, or what it needs. */
  line: string;
  /** It is the person's move. */
  yours: boolean;
  /** What a press can do now. */
  stop: boolean;
  again: "Follow again" | "Try again" | null;
}

/** Why nothing was opened. The plane looks again only where something may have changed since. */
const BEFORE: Partial<Record<MissionFollowReason, { line: string; again?: boolean }>> = {
  mission_failed: { line: "The mission did not finish, so no pull request was opened." },
  own_checks_failed: { line: "The mission's own checks failed, so no pull request was opened." },
  not_checked: { line: "This work was not checked, so no pull request was opened.", again: true },
  no_changes: { line: "The mission changed no files, so there is nothing to open." },
  workflow_files: { line: "The work changes GitHub's own setup files, so you have to open this one yourself." },
  other_start: { line: "The mission started from other work that is not merged yet, so no pull request was opened.", again: true },
  not_set_up: { line: "The server is not set up for this repository any more.", again: true },
  push_failed: { line: "The work could not be sent to GitHub.", again: true },
  unsure: { line: "GitHub did not say whether the pull request was opened. Look there before you open one yourself." },
};
const EITHER: Partial<Record<MissionFollowReason, string>> = {
  branch_moved: "Someone else changed the branch on GitHub, so nothing more is sent to it.",
  other_pull_request: "The pull request on this branch is not the one that was opened here.",
  github_refused: "GitHub refused the server's key, or what it asked for.",
};

/** Pure: what one followed mission shows now. Names of checks are GitHub's words and stay text. */
export function followRead(follow: MissionFollow): FollowRead {
  const pr = follow.pullRequest;
  const read = (points: PointState[], line: string, more: Partial<FollowRead> = {}): FollowRead => ({ points, line, yours: false, stop: true, again: null, ...more });
  switch (follow.state) {
    case "waiting": return read(["now", "next", "next", "next", "next"], "A pull request opens when this mission ends well.");
    case "opening": return read(["now", "next", "next", "next", "next"], "The pull request is on its way.");
    case "checks": return read(["past", "now", "next", "next", "next"], "Checks are running.");
    case "fixing": return read(["past", "bad", "now", "next", "next"], "A check failed, and the agent is fixing it.");
    case "merged": return read(["past", "past", "next", "past", "past"], "Merged. This mission is finished.", { stop: false });
    case "closed": return read([pr ? "past" : "next", "next", "next", "next", "next"], "The pull request was closed without a merge.", { stop: false });
    case "stopped": return read([pr ? "past" : "next", "next", "next", "next", "next"], "You stopped following this one. Nothing more happens by itself.", { stop: false, again: "Follow again" });
    case "your-turn": {
      const why = follow.reason;
      if (!pr) {
        const before = why && BEFORE[why];
        return read(["bad", "next", "next", "now", "next"], before?.line ?? (why && EITHER[why]) ?? "No pull request was opened.",
          { yours: true, again: !before || before.again ? "Try again" : null });
      }
      if (why === "ready") return read(["past", "past", "next", "now", "next"], "All checks passed. It waits for you on GitHub.", { yours: true });
      if (why === "no_github_checks") return read(["past", "next", "next", "now", "next"], "GitHub ran no checks on it, so look at it yourself.", { yours: true });
      if (why === "checks_failed") return read(["past", "bad", "next", "now", "next"], failedLine(follow.failed ?? []), { yours: true });
      return read(["past", "next", "next", "now", "next"], (why && EITHER[why]) ?? "This one needs you.", { yours: true });
    }
  }
}
const failedLine = (failed: readonly { name: string }[]): string =>
  failed.length === 0 ? "A check failed." : failed.length === 1 ? "One check failed:" : `${failed.length} checks failed:`;

/** A mission may be offered a pull request once it ended well and changed something. */
export const canOffer = (state: string, changed: number): boolean => state === "COMPLETED" && changed > 0;
