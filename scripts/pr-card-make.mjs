#!/usr/bin/env node
// pr-card-make: writes the card of a pull request (see scripts/pr-card.mjs). Run it by the author of the pull
// request, on its branch, after the last commit; then commit the two files and run `pr-card.mjs check`.
//
//   node scripts/pr-card-make.mjs --changed "..." --feel "..." --risk "..." [--picture FILE.png]
//        [--base REF] [--name NAME]
//
//   --changed  what changed           one plain Hebrew sentence each, for a person who does not read code
//   --feel     what the user will feel
//   --risk     what may break. "Nothing" is an answer only with its reason
//   --picture  a screenshot to put on the card, for a change that can be seen
//   --base     what the pull request merges into (default origin/main; fetch it first)
//   --name     the file name (default: from the branch, so the next pull request of a branch replaces its card)
//
// The picture is drawn with the Chromium that the web tests use. PR_CARD_BROWSER names another one.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import process from "node:process";
import console from "node:console";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { CARDS_DIR, contentOf, FIELDS, git, MAX_PNG_BYTES, sentenceProblem } from "./pr-card.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const escape = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function cardHtml(card, picture) {
  const [first, ...rest] = FIELDS;
  return `<!doctype html><html lang="he" dir="rtl"><meta charset="utf-8"><style>
body { margin: 0; background: #fff; }
main { width: 540px; box-sizing: border-box; padding: 32px; background: #fff; color: #16202e;
  font-family: "Noto Sans Hebrew", "Arial Hebrew", Arial, "Liberation Sans", "DejaVu Sans", sans-serif; line-height: 1.4; }
h1 { margin: 0; font-size: 28px; line-height: 1.3; }
img { display: block; max-width: 100%; max-height: 420px; margin: 24px auto 0; border: 1px solid #d5dbe3; border-radius: 8px; }
section { margin-top: 24px; font-size: 21px; }
small { display: block; font-size: 16px; color: #55637a; }
.risk small { color: #a34f00; font-weight: 700; }
</style><main><small>${first[1]}</small><h1><bdi>${escape(card[first[0]])}</bdi></h1>
${picture ? `<img src="data:image/png;base64,${picture.toString("base64")}">` : ""}
${rest.map(([key, label]) => `<section class="${key}"><small>${label}</small><bdi>${escape(card[key])}</bdi></section>`).join("\n")}
</main></html>`;
}

async function launch() {
  const { chromium } = createRequire(path.join(here, "../apps/web/package.json"))("@playwright/test");
  const known = [process.env.PR_CARD_BROWSER, chromium.executablePath(), "/opt/pw-browsers/chromium", "/usr/bin/chromium", "/usr/bin/google-chrome"];
  const executablePath = known.find((p) => p && existsSync(p));
  if (!executablePath) throw new Error("no Chromium found: run `pnpm --filter @agent-plane/web exec playwright install chromium`, or set PR_CARD_BROWSER");
  return chromium.launch({ executablePath });
}

export const draw = (card, picture) => drawHtml(cardHtml(card, picture));

/** A picture of the <main> of a page. */
export async function drawHtml(html) {
  const browser = await launch();
  try {
    const page = await browser.newPage({ viewport: { width: 540, height: 400 }, deviceScaleFactor: 2 });
    await page.setContent(html, { waitUntil: "load" });
    return await page.locator("main").screenshot({ type: "png" });
  } finally {
    await browser.close();
  }
}

async function main(argv) {
  const o = { base: "origin/main" };
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i].replace(/^--/, "");
    if (!["changed", "feel", "risk", "picture", "base", "name"].includes(key) || argv[i + 1] === undefined) throw new Error(`unknown argument or no value: ${argv[i]}`);
    o[key] = argv[i + 1];
  }
  for (const [key] of FIELDS) {
    const problem = sentenceProblem(o[key]);
    if (problem) throw new Error(`--${key} ${problem}`);
  }
  const repo = git(".", ["rev-parse", "--show-toplevel"]);
  if (git(repo, ["status", "--porcelain", "--", ".", `:(exclude)${CARDS_DIR}`])) throw new Error("commit the change first: the card describes commits, not local edits");
  const { content, files } = contentOf(repo, o.base, "HEAD");
  if (files === 0) throw new Error(`HEAD changes nothing over ${o.base}`);
  const name = (o.name ?? git(repo, ["branch", "--show-current"])).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 100);
  if (!name) throw new Error("not on a branch: give the card a --name");

  const card = { changed: o.changed, feel: o.feel, risk: o.risk };
  const png = await draw(card, o.picture ? readFileSync(o.picture) : null);
  if (png.length > MAX_PNG_BYTES) throw new Error(`the card is ${png.length} bytes, above ${MAX_PNG_BYTES}: crop the picture`);
  const file = path.join(repo, CARDS_DIR, name);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(`${file}.png`, png);
  writeFileSync(`${file}.json`, JSON.stringify({ ...card, content, png: createHash("sha256").update(png).digest("hex") }, null, 2) + "\n");
  console.log(`${CARDS_DIR}${name}.png (${png.length} bytes) and .json written. Look at the picture, commit both, then: node scripts/pr-card.mjs check`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`pr-card-make: ${err.message}`);
    process.exitCode = 2;
  });
}
