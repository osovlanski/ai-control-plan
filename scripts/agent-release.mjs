#!/usr/bin/env node
// agent-release: prepares the approval of an installed agent, for a pull request that itay merges. It writes the
// entry in `releases` (packages/core/src/installed-agents.ts) and draws a permissions card. It approves nothing.
//
//   node scripts/agent-release.mjs --cockpit DIR --agent ID [--no-question NAME,NAME] [--picture FILE.png] [--plane DIR]
//
//   --cockpit      a clean checkout of Cockpit at its origin/main. Its files are read from git, none of them runs
//   --no-question  tools that may run without a permission question. Type here only what itay answered: neither the
//                  manifest nor the spec can fill it. For an agent that is already approved, these are added to the
//                  tools that keep their permission
//   --picture      where to put the card, for `pr-card-make.mjs --picture` (default: in the temporary folder)
//   --plane        the checkout to write in (default: this one)
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import console from "node:console";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { drawHtml } from "./pr-card-make.mjs";

const ts = createRequire(import.meta.url)("typescript");
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const RELEASES_FILE = "packages/core/src/installed-agents.ts";
const DIGEST = /^sha256:[0-9a-f]{64}$/;

export function options(argv, known) {
  const o = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i].replace(/^--/, "");
    if (!argv[i].startsWith("--") || !known.includes(key) || argv[i + 1] === undefined) throw new Error(`unknown argument or no value: ${argv[i]}`);
    o[key] = argv[i + 1];
  }
  if (!/^[a-z][a-z0-9-]{0,47}$/.test(o.agent ?? "")) throw new Error("--agent needs the id of one agent");
  return o;
}

/** The objects of the one list called `name` in a source text, with the place of each value. The text is parsed, never run. */
function entries(text, name) {
  const source = ts.createSourceFile("list.ts", text, ts.ScriptTarget.Latest, true);
  const lists = [];
  (function visit(node) {
    if ((ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node)) && node.name.getText() === name && node.initializer && ts.isArrayLiteralExpression(node.initializer)) lists.push(node.initializer);
    ts.forEachChild(node, visit);
  })(source);
  if (lists.length !== 1) throw new Error(`cannot find the list "${name}"`);
  return lists[0].elements.map((node) => {
    if (!ts.isObjectLiteralExpression(node)) throw new Error(`"${name}" holds something that is not a plain entry`);
    const values = {};
    const places = {};
    for (const p of node.properties) {
      if (!ts.isPropertyAssignment(p)) throw new Error(`"${name}" holds something that is not a plain entry`);
      const [key, v] = [p.name.getText(), p.initializer];
      if (key in places) throw new Error(`"${name}" names ${key} twice in one entry`);
      places[key] = v;
      if (ts.isStringLiteral(v)) values[key] = v.text;
      else if (ts.isArrayLiteralExpression(v) && v.elements.every(ts.isStringLiteral)) values[key] = v.elements.map((e) => e.text);
    }
    return { node, values, places };
  });
}

function entryOf(text, list, id) {
  const all = entries(text, list);
  if (all.some((e) => !e.values.id)) throw new Error(`"${list}" holds an entry with no plain id`);
  const found = all.filter((e) => e.values.id === id);
  if (found.length > 1) throw new Error(`"${list}" holds ${id} twice`);
  return { entry: found[0], last: all.at(-1) };
}

/** What this Plane approved for an agent, or undefined. */
export function approvalOf(text, id) {
  return entryOf(text, "releases", id).entry?.values;
}

const git = (dir, args, encoding = "utf8") => {
  try {
    return execFileSync("git", ["-C", dir, ...args], { encoding, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 26 });
  } catch (err) {
    throw new Error(`git ${args[0]} failed in ${dir}: ${String(err.stderr ?? err.message).trim().split("\n")[0]}`, { cause: err });
  }
};

/** The agent's package as one commit of Cockpit holds it. */
function packageAt(dir, commit, id) {
  const base = `agents/${id}/`;
  const files = [`${base}agent-manifest.json`, `${base}index.mjs`, `${base}skill/SKILL.md`, "agent-kit/index.mjs"];
  const tree = git(dir, ["ls-tree", "-z", commit, "--", ...files]).split("\0");
  const sum = createHash("sha256");
  let manifest;
  for (const file of files) {
    if (!tree.some((l) => /^100(644|755) blob /.test(l) && l.endsWith(`\t${file}`))) throw new Error(`Cockpit has no plain file ${file} at ${commit.slice(0, 7)}`);
    const bytes = git(dir, ["cat-file", "blob", `${commit}:${file}`], "buffer");
    sum.update(`${createHash("sha256").update(bytes).digest("hex")}  ${file}\n`);
    manifest ??= JSON.parse(bytes.toString("utf8"));
  }
  const spec = `agents/specs/${id}.json`;
  return { digest: `sha256:${sum.digest("hex")}`, manifest,
    spec: git(dir, ["ls-tree", commit, "--", spec]) ? JSON.parse(git(dir, ["cat-file", "blob", `${commit}:${spec}`])) : null };
}

function checkManifest({ manifest: m }, id) {
  if (m.id !== id) throw new Error(`the manifest is of "${m.id}"`);
  const names = m.tools.map((t) => t.name);
  if (!names.length || new Set(names).size !== names.length || names.some((n) => typeof n !== "string" || !n.startsWith(`${id}.`) || !/^[a-z0-9_.-]+$/.test(n))) throw new Error(`every tool needs its own name that starts with "${id}."`);
  const other = m.tools.find((t) => !["read", "write_local"].includes(t.effect));
  if (other || m.askFirst?.length) throw new Error(`${other?.name ?? m.askFirst[0]} needs a handler in the host first. Only read and write_local tools can be approved here`);
}

/** The last package in Cockpit's history with this digest, or null. */
function packageWith(dir, id, digest) {
  for (const commit of git(dir, ["log", "--full-history", "--format=%H", "HEAD", "--", `agents/${id}`, "agent-kit/index.mjs"]).split("\n").filter(Boolean)) {
    let found;
    try { found = packageAt(dir, commit, id); } catch { continue; } // the agent did not exist yet, or not whole
    if (found.digest === digest) return found;
  }
  return null;
}

const listText = (names) => `[${names.map((n) => JSON.stringify(n)).join(", ")}]`;

/** Works everything out and writes nothing. */
export function prepare({ cockpit, agent: id, noQuestion = [], text }) {
  if (git(cockpit, ["status", "--porcelain", "--untracked-files=all"])) throw new Error("the Cockpit checkout has local changes. Use a clean one");
  git(cockpit, ["fetch", "--quiet", "origin", "+refs/heads/main:refs/remotes/origin/main"]);
  const commit = git(cockpit, ["rev-parse", "HEAD"]).trim();
  if (commit !== git(cockpit, ["rev-parse", "refs/remotes/origin/main"]).trim()) throw new Error("the Cockpit checkout is not at its origin/main. An approval is only for what is merged");

  const now = packageAt(cockpit, commit, id);
  const pin = entryOf(git(cockpit, ["cat-file", "blob", `${commit}:agentCatalog.mjs`]), "packages", id).entry?.values.digest;
  if (!pin) throw new Error(`Cockpit's catalog has no ${id}`);
  if (pin !== now.digest) throw new Error(`the files of ${id} give ${now.digest}, and Cockpit's catalog says ${pin}`);
  checkManifest(now, id);

  const tools = now.manifest.tools;
  for (const name of noQuestion) {
    const tool = tools.find((t) => t.name === name);
    if (!tool) throw new Error(`${name} is not a tool of ${id}`);
    if (tool.effect !== "read") throw new Error(`${name} writes (${tool.effect}), so it always asks`);
  }

  const { entry: approved, last } = entryOf(text, "releases", id);
  const old = approved?.values;
  if (approved && !(DIGEST.test(old.packageDigest) && old.tools && (old.readTools || !approved.places.readTools))) throw new Error(`the entry of ${id} in ${RELEASES_FILE} is not in the known form`);
  const was = !old ? null : old.packageDigest === now.digest ? now : packageWith(cockpit, id, old.packageDigest);
  // A permission stays only for a tool that is exactly what it was when it was given.
  const same = (name) => {
    const [a, b] = [was?.manifest, now.manifest].map((m) => m?.tools.find((t) => t.name === name));
    return a && b?.effect === "read" && ["description", "params", "effect"].every((k) => isDeepStrictEqual(a[k], b[k]));
  };
  const kept = (old?.readTools ?? []).filter(same);
  const dropped = (old?.readTools ?? []).filter((n) => !kept.includes(n) && !noQuestion.includes(n));
  const next = { packageDigest: now.digest, tools: tools.map((t) => t.name),
    readTools: tools.map((t) => t.name).filter((n) => kept.includes(n) || noQuestion.includes(n)) };

  let out = text;
  if (!approved) {
    if (!last) throw new Error("the list of approvals is empty");
    const at = last.node.getEnd();
    out = `${text.slice(0, at)}, {\n  id: ${JSON.stringify(id)},\n  packageDigest: ${JSON.stringify(next.packageDigest)},\n  tools: ${listText(next.tools)},\n${next.readTools.length ? `  readTools: ${listText(next.readTools)},\n` : ""}}${text.slice(at)}`;
  } else {
    const edits = [];
    const put = (key, value) => { if (!isDeepStrictEqual(old[key], next[key])) edits.push([approved.places[key].getStart(), approved.places[key].getEnd(), value]); };
    put("packageDigest", JSON.stringify(next.packageDigest));
    put("tools", listText(next.tools));
    if (old.readTools) put("readTools", listText(next.readTools));
    else if (next.readTools.length) edits.push([approved.places.tools.getEnd(), approved.places.tools.getEnd(), `,\n  readTools: ${listText(next.readTools)}`]);
    for (const [from, to, value] of edits.sort((a, b) => b[0] - a[0])) out = out.slice(0, from) + value + out.slice(to);
  }
  if (!isDeepStrictEqual({ readTools: [], ...approvalOf(out, id) }, { readTools: [], ...old, id, ...next })) throw new Error("the new entry did not come out as planned");

  return { text: out, changed: out !== text, commit, digest: now.digest, old, next, dropped,
    asked: (now.spec?.noQuestion ?? []).filter((n) => !next.readTools.includes(n)),
    html: cardOf(id, now, next, old ? { was, old } : null) };
}

const escape = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** What the agent may do, as [label, items]. `pkg` is null when the approved version is not in Cockpit's history. */
function rows(id, pkg, approval) {
  const free = approval.readTools ?? [];
  const effect = (n) => pkg?.manifest.tools.find((t) => t.name === n)?.effect;
  const short = (names) => names.map((n) => n.slice(id.length + 1));
  const secrets = (pkg?.manifest.secretRefs ?? []).map((s) => s.name);
  const asks = (pick) => (pkg ? short(approval.tools.filter((n) => !free.includes(n) && pick(effect(n)))) : ["לא ידוע: הגרסה הקודמת לא נמצאה"]);
  const spec = (value) => (pkg?.spec ? value(pkg.spec) : ["לא ידוע: אין מפרט לגרסה הזו"]);
  return [
    ["רץ בלי שאלה", short(free)],
    ["קורא, ושואל לפני כן", asks((e) => e === "read")],
    ["כותב אצלו, ושואל לפני כן", asks((e) => e === "write_local")],
    ["מה הוא שומר", spec((s) => [...(s.storage?.holds ?? []), ...(s.memory?.items ?? [])])],
    ["לאילו אתרים הוא פונה, לפי המפרט", spec((s) => s.hosts ?? [])],
    ...(secrets.length ? [["סודות שהוא מבקש", secrets]] : []),
  ];
}

function cardOf(id, now, next, before) {
  const items = (list) => (list.length ? list.map((i) => `<bdi>${escape(i)}</bdi>`).join(", ") : "כלום");
  const old = before && new Map(rows(id, before.was, before.old));
  const body = rows(id, now, next).map(([label, list]) => {
    const prior = old?.get(label) ?? [];
    const differs = old && !isDeepStrictEqual(prior, list);
    return `<section class="${differs ? "changed" : ""}"><small>${label}</small>${differs ? `<div class="old">לפני: ${items(prior)}</div><div>אחרי: ${items(list)}</div>` : `<div>${items(list)}</div>`}</section>`;
  }).join("\n");
  return `<!doctype html><html lang="he" dir="rtl"><meta charset="utf-8"><style>
body { margin: 0; background: #fff; }
main { width: 540px; box-sizing: border-box; padding: 20px 24px; background: #fff; color: #16202e;
  font-family: "Noto Sans Hebrew", "Arial Hebrew", Arial, "Liberation Sans", "DejaVu Sans", sans-serif; font-size: 18px; line-height: 1.35; }
h1 { margin: 0; font-size: 23px; }
section { margin-top: 12px; padding-inline-start: 10px; border-inline-start: 4px solid #d5dbe3; }
.changed { border-color: #a34f00; }
small { display: block; font-size: 15px; color: #55637a; }
.old { color: #55637a; }
</style><main><h1>${before ? "שינוי בהרשאות של" : "ההרשאות של"} <bdi>${escape(now.manifest.name)}</bdi></h1>
${body}
</main></html>`;
}

async function main(argv) {
  const o = options(argv, ["cockpit", "agent", "no-question", "picture", "plane"]);
  if (!o.cockpit) throw new Error("--cockpit needs the folder of a Cockpit checkout");
  const file = path.join(o.plane ?? root, RELEASES_FILE);
  const r = prepare({ cockpit: o.cockpit, agent: o.agent, noQuestion: (o["no-question"] ?? "").split(",").map((n) => n.trim()).filter(Boolean), text: readFileSync(file, "utf8") });
  console.log(`${o.agent} at Cockpit ${r.commit.slice(0, 7)}: ${r.digest}, the same as its catalog.`);
  if (r.old && r.changed) console.log(`Before: ${JSON.stringify({ packageDigest: r.old.packageDigest, tools: r.old.tools, readTools: r.old.readTools ?? [] }, null, 2)}`);
  if (r.changed) console.log(`${r.old ? "After" : "New"}: ${JSON.stringify(r.next, null, 2)}`);
  if (r.dropped.length) console.log(`These lost their "no question", because the tool changed or is gone: ${r.dropped.join(", ")}. Name them again only after itay's answer.`);
  if (r.asked.length) console.log(`The spec asks for "no question" on: ${r.asked.join(", ")}. That is a request. Not given.`);
  if (!r.changed) return console.log(`Nothing to change in ${RELEASES_FILE}.`);
  const picture = o.picture ?? path.join(tmpdir(), `agent-${o.agent}-permissions.png`);
  writeFileSync(picture, await drawHtml(r.html));
  writeFileSync(file, r.text);
  console.log(`Wrote ${file}\nand the card ${picture}. Look at it, then give it to pr-card-make.mjs --picture.\nNothing is approved until itay merges the pull request.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`agent-release: ${err.message}`);
    process.exitCode = 1;
  });
}
