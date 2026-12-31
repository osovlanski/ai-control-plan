import type { MissionFollow, MissionFollowReason, MissionFollowTurn } from "../api.js";

export const POINTS = ["Opened", "Checks", "Fixing", "Your turn", "Merged"] as const;
export type PointState = "past" | "now" | "bad" | "next";
export interface FollowRead {
  points: PointState[];
  /** One sentence: what happens now, or what it needs. */
  line: string;
  /** The checks that failed belong after the sentence. */
  names: boolean;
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
/** The pull request is open, its checks fail, and no other try starts by itself. */
const HANDED: Partial<Record<MissionFollowReason, string>> = {
  fix_failed: "The agent could not finish the fix.",
  fix_changed_nothing: "The agent found nothing to change.",
  tries_used: "Three tries did not fix it.",
  budget_used: "The tries used what this mission may spend.",
  workflow_files: "The fix changes GitHub's own setup files, so that part is yours.",
  own_checks_failed: "The fix did not pass the mission's own checks, so it was not sent.",
  not_checked: "The fix was not checked, so it was not sent.",
  push_failed: "The fix could not be sent to GitHub.",
};
const TRIES = 3;

/** Pure: what one followed mission shows now. Names of checks are GitHub's words and stay text. */
export function followRead(follow: MissionFollow): FollowRead {
  const pr = follow.pullRequest, failed = follow.failed ?? [], tries = follow.tries ?? 0, fixed: PointState = tries ? "past" : "next";
  const read = (points: PointState[], line: string, more: Partial<FollowRead> = {}): FollowRead => ({ points, line, names: false, yours: false, stop: true, again: null, ...more });
  switch (follow.state) {
    case "waiting": return read(["now", "next", "next", "next", "next"], "A pull request opens when this mission ends well.");
    case "opening": return read(["now", "next", "next", "next", "next"], "The pull request is on its way.");
    case "checks": return failed.length
      ? read(["past", "bad", "now", "next", "next"], `The agent starts a fix as soon as it is free. ${failedLine(failed)}`, { names: true })
      : read(["past", "now", "next", "next", "next"], tries ? `Checks are running again, after try ${tries} of ${TRIES}.` : "Checks are running.");
    case "fixing": return read(["past", "bad", "now", "next", "next"], follow.fix?.waits ? `The fix waits for your answer, try ${tries} of ${TRIES}.`
      : `The agent is fixing it, try ${tries} of ${TRIES}${failed.length ? ":" : "."}`, { names: !follow.fix?.waits });
    case "merged": return read(["past", "past", fixed, "past", "past"], "Merged. This mission is finished.", { stop: false });
    case "closed": return read([pr ? "past" : "next", "next", "next", "next", "next"], "The pull request was closed without a merge.", { stop: false });
    case "stopped": return read([pr ? "past" : "next", "next", "next", "next", "next"], "You stopped following this one. Nothing more happens by itself.", { stop: false, again: "Follow again" });
    case "your-turn": {
      const why = follow.reason;
      if (!pr) {
        const before = why && BEFORE[why];
        return read(["bad", "next", "next", "now", "next"], before?.line ?? (why && EITHER[why]) ?? "No pull request was opened.",
          { yours: true, again: !before || before.again ? "Try again" : null });
      }
      if (why === "ready") return read(["past", "past", fixed, "now", "next"], "All checks passed. It waits for you on GitHub.", { yours: true });
      if (why === "still_draft") return read(["past", "past", fixed, "now", "next"], "All checks passed. It is still a draft, so mark it ready on GitHub.", { yours: true });
      if (why === "no_github_checks") return read(["past", "next", "next", "now", "next"], "GitHub ran no checks on it, so look at it yourself.", { yours: true });
      if (why === "checks_failed") return read(["past", "bad", "next", "now", "next"], failedLine(failed), { yours: true, names: true });
      if (why && HANDED[why]) return read(["past", "bad", "bad", "now", "next"], `${HANDED[why]}${failed.length ? ` ${failedLine(failed)}` : ""}`, { yours: true, names: true });
      return read(["past", "next", "next", "now", "next"], (why && EITHER[why]) ?? "This one needs you.", { yours: true });
    }
  }
}
const failedLine = (failed: readonly { name: string }[]): string =>
  failed.length === 0 ? "A check failed." : failed.length === 1 ? "One check failed:" : `${failed.length} checks failed:`;

/** The same sentence for a row of the mission list, which carries no names of checks. */
export const turnLine = (turn: MissionFollowTurn): string => followRead({ state: "your-turn", startedAt: "", updatedAt: "", ...turn }).line;

/** Two or three words for its row in the list. */
export const turnLabel = ({ pullRequest, reason }: MissionFollowTurn): string =>
  pullRequest ? `Pull request ${pullRequest.number} ${reason === "ready" ? "is ready" : "needs you"}` : "No pull request yet";

/** A mission may be offered a pull request once it ended well and changed something. */
export const canOffer = (state: string, changed: number): boolean => state === "COMPLETED" && changed > 0;
