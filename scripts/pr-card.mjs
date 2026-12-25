#!/usr/bin/env node
// pr-card: every pull request carries a card for itay: one PNG and three plain Hebrew sentences (what changed,
// what we will feel, what may break). The author of the pull request writes it with scripts/pr-card-make.mjs.
// This file reads and checks cards. The box runs a copy installed beside `aos-deploy`, so it uses only Node
// built-ins and git: no package from this repository, no network.
//
//   node scripts/pr-card.mjs check    [--repo DIR] [--base REF] [--head REF] [--github OWNER/REPO]
//        Does the pull request base..head carry a card that fits its latest content? Prints the Markdown for
//        the pull request's description.  Exit 0 yes, 3 no (missing, out of date or not valid), 2 git could not answer.
//   node scripts/pr-card.mjs announce --repo DIR --deployed SHA --target SHA --github OWNER/REPO
//        For aos-deploy: the first line is the URL of the newest card's picture, or empty. The rest is the text
//        of the cards that the deploy brings, newest first.  Exit 0, or 2 when git could not answer.
//
// A card is docs/pr-cards/NAME.json and NAME.png, committed on the pull request's branch. A file cannot name the
// commit that holds it, so the card names what it describes: `content`, a hash of the pull request's own changes
// (paths, modes, added and removed lines), without the cards. Any later change to them makes the card out of date.
// Merging main does not, also when main changed other lines of the same files. Line numbers and empty lines do not count.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import process from "node:process";
import console from "node:console";
import { Buffer } from "node:buffer";
import { fileURLToPath } from "node:url";
import path from "node:path";

export const CARDS_DIR = "docs/pr-cards/";
export const FIELDS = [["changed", "מה השתנה"], ["feel", "מה נרגיש"], ["risk", "מה עלול להישבר"]];
export const MAX_SENTENCE = 140;
export const MAX_PNG_BYTES = 400_000; // it stays in git history for good
// ntfy turns a message above 4,096 bytes into a file. aos-deploy adds its own lines after this text.
const MAX_TEXT_BYTES = 3_000;
const MAX_STEPS = 10;
const CARD_PATH = /^docs\/pr-cards\/[a-z0-9][a-z0-9-]{0,99}\.json$/;
const PNG_MAGIC = Buffer.from("89504e470d0a1a0a", "hex");

export class GitError extends Error {}

function gitRaw(repo, args) {
  try {
    return execFileSync("git", ["-C", repo, ...args], { stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
  } catch (err) {
    throw new GitError(`git ${args[0]}: ${(err.stderr || err.message || "").toString().trim().split("\n")[0]}`);
  }
}
export const git = (repo, args) => gitRaw(repo, args).toString("utf8").trim();
const sha256 = (data) => createHash("sha256").update(data).digest("hex");

/** Why a sentence cannot go on a card, or null. */
export function sentenceProblem(value) {
  if (typeof value !== "string" || value !== value.trim() || value.length < 8) return "is missing or too short";
  if (value.length > MAX_SENTENCE) return `is ${value.length} characters long; the limit is ${MAX_SENTENCE}`;
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) return "has a line break or an invisible character";
  if (/[`{}<>\\_]|:\/\//.test(value)) return "has code or a link in it; say it in plain words";
  if (/[.!?]\s+\S/.test(value)) return "is more than one sentence";
  const hebrew = value.match(/[א-ת]/g)?.length ?? 0;
  if (hebrew <= (value.match(/[A-Za-z]/g)?.length ?? 0)) return "is not mostly Hebrew";
  return null;
}

/** What the pull request leaves changed: a hash without the cards, and the cards it brings. */
export function contentOf(repo, base, head) {
  const from = git(repo, ["merge-base", base, head]);
  const parts = gitRaw(repo, ["diff-tree", "-r", "-z", "--no-renames", "--no-abbrev", from, head]).toString("utf8").split("\0");
  // Every option that a user's git config or a .gitattributes could change is fixed here: the author's machine, CI
  // and the box have to get the same hash.
  const patch = gitRaw(repo, ["diff-tree", "-r", "-p", "-U0", "--text", "--no-renames", "--no-color", "--no-ext-diff", "--no-textconv",
    "--diff-algorithm=myers", "--no-indent-heuristic", "--src-prefix=a/", "--dst-prefix=b/", "-O/dev/null", from, head, "--", ".", `:(exclude)${CARDS_DIR}`]);
  // `index` and `@@` lines name whole files and line numbers; a line of a file always starts with + or -.
  // Empty lines are left out: which one of two git calls the added one depends on what is around it.
  const lines = patch.toString("latin1").split("\n").filter((l) => !/^(index |@@ |[+-]$)/.test(l)).join("\n");
  const files = [];
  const cards = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const [, mode] = parts[i].split(" ");
    const file = parts[i + 1];
    if (!file.startsWith(CARDS_DIR)) files.push(`${mode} ${file}\0`);
    else if (CARD_PATH.test(file) && mode === "100644") cards.push(file);
  }
  return { content: sha256(files.sort().join("") + lines), files: files.length, cards };
}

/** The card of the pull request base..head: { state: "ok" | "missing" | "stale" | "invalid", detail, card, image }. */
export function readCard(repo, base, head) {
  const { content, cards } = contentOf(repo, base, head);
  let found = { state: "missing", detail: `no card in ${CARDS_DIR}` };
  for (const file of cards) {
    let card;
    try {
      card = JSON.parse(gitRaw(repo, ["show", `${head}:${file}`]).toString("utf8"));
    } catch (err) {
      if (err instanceof GitError) throw err;
      found = { state: "invalid", detail: `${file} is not JSON` };
      continue;
    }
    if (card?.content !== content) {
      if (found.state === "missing") found = { state: "stale", detail: `${file} describes an earlier version of this change` };
      continue;
    }
    const problem = FIELDS.map(([key]) => [key, sentenceProblem(card[key])]).find(([, p]) => p);
    if (problem) return { state: "invalid", detail: `${file}: "${problem[0]}" ${problem[1]}` };
    const image = file.replace(/\.json$/, ".png");
    if (!git(repo, ["ls-tree", head, "--", image]).startsWith("100644 blob")) return { state: "invalid", detail: `${image} is missing` };
    const png = gitRaw(repo, ["show", `${head}:${image}`]);
    if (!png.subarray(0, 8).equals(PNG_MAGIC) || png.length > MAX_PNG_BYTES) return { state: "invalid", detail: `${image} is not a PNG of at most ${MAX_PNG_BYTES} bytes` };
    if (sha256(png) !== card.png) return { state: "invalid", detail: `${image} is not the picture made with this text` };
    return { state: "ok", detail: file, card, image };
  }
  return found;
}

const imageUrl = (github, sha, image) => `https://raw.githubusercontent.com/${github}/${sha}/${image}`;

/** The text and picture for the message before a deploy. Never throws for a bad card: it says so in the text. */
export function announce({ repo, deployed, target, github }) {
  const steps = git(repo, ["rev-list", "--first-parent", "--parents", `${deployed}..${target}`]).split("\n").filter(Boolean);
  let url = "";
  let text = "";
  let shown = 0;
  for (const step of steps.slice(0, MAX_STEPS)) {
    const [sha, base, head] = step.split(" ");
    const number = /^Merge pull request #(\d+)/.exec(git(repo, ["log", "-1", "--format=%s", sha]))?.[1];
    const name = number ? `PR ${number}` : sha.slice(0, 7);
    const found = head ? readCard(repo, base, head) : { state: "missing" };
    const block = found.state === "ok"
      ? `${name}\n${FIELDS.map(([key, label]) => `${label}: ${found.card[key]}`).join("\n")}\n\n`
      : `${name}: ${found.state === "missing" ? "אין כרטיס" : "הכרטיס לא מתאים לגרסה הזאת"}\n\n`;
    if (Buffer.byteLength(text + block) > MAX_TEXT_BYTES) break;
    text += block;
    shown++;
    if (!url && found.state === "ok") url = imageUrl(github, sha, found.image);
  }
  if (steps.length > shown) text += `ועוד שינויים: ${steps.length - shown}\n\n`;
  return { url, text };
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const o = { command, repo: ".", base: "origin/main", head: "HEAD", github: "osovlanski/ai-control-plan" };
  const flags = { check: ["repo", "base", "head", "github"], announce: ["repo", "deployed", "target", "github"] }[command];
  if (!flags) throw new Error("say what to do: check or announce");
  for (let i = 0; i < rest.length; i += 2) {
    const key = rest[i].replace(/^--/, "");
    if (!flags.includes(key) || rest[i + 1] === undefined) throw new Error(`unknown argument or no value: ${rest[i]}`);
    o[key] = rest[i + 1];
  }
  if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(o.github)) throw new Error("--github must be OWNER/REPO");
  if (command === "announce" && !(o.deployed && o.target)) throw new Error("--deployed and --target are required");
  return o;
}

export function main(argv) {
  let o;
  try {
    o = parseArgs(argv);
  } catch (err) {
    console.error(`pr-card: ${err.message}`);
    return 2;
  }
  try {
    if (o.command === "announce") {
      const { url, text } = announce(o);
      process.stdout.write(`${url}\n${text}`);
      return 0;
    }
    const head = git(o.repo, ["rev-parse", "--verify", `${o.head}^{commit}`]);
    const found = readCard(o.repo, o.base, head);
    if (found.state !== "ok") {
      console.error(`pr-card: ${found.state}: ${found.detail}. Write one with scripts/pr-card-make.mjs.`);
      return 3;
    }
    const alt = FIELDS.map(([key]) => found.card[key]).join(" ").replace(/[[\]]/g, "");
    console.log(`![${alt}](${imageUrl(o.github, head, found.image)})`);
    return 0;
  } catch (err) {
    if (!(err instanceof GitError)) throw err;
    console.error(`pr-card: could not tell: ${err.message}`);
    return 2;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
