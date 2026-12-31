/** What the site and `aos version` say about the installed version (API 2.80), so both say the same. */
import type { InstalledVersion, VersionChange } from "./contracts.js";

export type VersionTone = "ok" | "coming" | "needs-you" | "failed" | "off";
export interface VersionWords { tone: VersionTone; title: string; text: string }

/** What a merge that cannot install by itself changes: the human classes of `scripts/deploy-classify.mjs`. */
const CHANGES: Record<string, string> = {
  migration: "existing data in the database", deps: "the packages", host: "the server’s setup", guard: "the update tool itself", ci: "the checks on GitHub",
};
/** The other reasons `setup/aos-deploy` gives. One that is not here gets the last sentence of `reasonText`. */
const REASONS: Record<string, string> = {
  "approval and CI": "Its checks on GitHub did not pass.",
  checkout: "Files of the installed version were changed by hand on the server.",
  deployed: "The server runs something that is not on main.",
  disk: "The server is short on disk space.",
  interrupted: "An update stopped halfway. Look at the server.",
  notification: "The server cannot send its message about an update.",
};

function reasonText(reasons: readonly string[]): string {
  const changes = reasons.flatMap((r) => (Object.hasOwn(CHANGES, r) ? [CHANGES[r]!] : []));
  if (changes.length) return `It changes ${changes.length > 1 ? `${changes.slice(0, -1).join(", ")} and ${changes.at(-1)}` : changes[0]}, so it can’t install by itself.`;
  const known = reasons.find((r) => Object.hasOwn(REASONS, r));
  return known ? REASONS[known]! : "Run aos-deploy --dry-run on the server to see why.";
}

export const changeText = (c: VersionChange) => (c.pullRequest ? `#${c.pullRequest} ${c.title}` : c.title);

/** Null where no automatic update is set up. `when` writes a time the way its reader does, `clock` only its hour. */
export function updateWords(v: InstalledVersion, now: number, when: (iso: string) => string, clock: (iso: string) => string): VersionWords | null {
  const u = v.updates;
  if (!u) return null;
  const next = u.number !== null && u.number !== v.number ? String(u.number) : "A new version", runs = v.number === null ? "The previous version" : String(v.number);
  switch (u.state) {
    case "installing": return u.changes.length ? { tone: "coming", title: `${next} is being installed`, text: "The site may be away for a minute." }
      : { tone: "coming", title: "Just installed", text: "It is watched for a few minutes. If it fails, the previous version comes back." };
    case "needs-you": return { tone: "needs-you", title: `${next} waits for you`, text: reasonText(u.reasons) };
    case "failed": {
      const after = u.paused ? "Updates are off until you allow them again on the server." : "The next merge is a new try.";
      return u.wentBack ? { tone: "failed", title: `${next} didn’t start well`, text: `${runs} is back and running. ${after}` } : { tone: "failed", title: `${next} couldn’t be installed`, text: `${runs} keeps running. ${after}` };
    }
    case "off": return { tone: "off", title: "Updates are off", text: "Nothing new installs until you allow it again on the server." };
  }
  // Nothing looked for a while, so "up to date" would be a guess.
  if (u.late) return { tone: "needs-you", title: "Updates aren’t being checked", text: u.checkedAt ? `The last look was ${when(u.checkedAt)}.` : "The last look for an update failed." };
  if (u.state === "current") return { tone: "ok", title: "Up to date", text: "Nothing waits to be installed." };
  return { tone: "coming", title: `${next} is on its way`, text: `Installs when no mission runs${u.notBefore && Date.parse(u.notBefore) > now ? `, from ${clock(u.notBefore)}` : ""}.` };
}
