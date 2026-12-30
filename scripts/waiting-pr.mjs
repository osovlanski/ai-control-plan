#!/usr/bin/env node
// waiting-pr: what the server shows about one pull request: why it waits for itay's click, its card and the picture.
// The answer of merge-lane.mjs and pr-card.mjs as JSON, so the server never holds a second version of the rule.
// It only reads git objects that are already in DIR: no network, and no code of the pull request runs.
//
//   node scripts/waiting-pr.mjs DIR BASE HEAD BRANCH
//        { reasons: [{ name, detail }], card: { changed, feel, risk } | null, picture: base64 | null }
//        No reasons: it is in the ordinary lane.  Exit 0, or 2 when git could not answer.
import { execFileSync } from "node:child_process";
import process from "node:process";
import console from "node:console";
import { laneOf } from "./merge-lane.mjs";
import { FIELDS, GitError, MAX_PNG_BYTES, readCard } from "./pr-card.mjs";

const [repo, base, head, branch] = process.argv.slice(2);
try {
  const reasons = laneOf(repo, base, head, branch);
  const { card, image } = readCard(repo, base, head);
  const picture = image && execFileSync("git", ["-C", repo, "show", `${head}:${image}`], { maxBuffer: MAX_PNG_BYTES + 1 });
  process.stdout.write(JSON.stringify({
    reasons,
    card: card && image ? Object.fromEntries(FIELDS.map(([key]) => [key, card[key]])) : null,
    picture: picture ? picture.toString("base64") : null,
  }));
} catch (err) {
  if (!(err instanceof GitError)) throw err;
  console.error(`waiting-pr: could not tell: ${err.message}`);
  process.exitCode = 2;
}
