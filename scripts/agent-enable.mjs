#!/usr/bin/env node
// agent-enable: installs an approved agent in Cockpit and pins it in this Plane's config.yaml. Run it on the server,
// from the Plane's operator folder. It checks everything before the first change, and never restarts anything.
//
//   node scripts/agent-enable.mjs --agent ID            checks, and says what it would do
//   node scripts/agent-enable.mjs --agent ID --apply    does it
//
// Only for a first install. Updating an installed agent is a later stage: until then it is done by hand, with a copy of
// the agent's store first, because an older package refuses a store that a newer one has changed.
/* global AbortSignal, fetch, structuredClone, URL */
import { accessSync, constants, copyFileSync, chmodSync, existsSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import path from "node:path";
import process from "node:process";
import console from "node:console";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { approvalOf, options, RELEASES_FILE } from "./agent-release.mjs";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const { parseDocument } = createRequire(path.join(root, "apps/api/package.json"))("yaml");
const LIST = ["composer", "assets", "allowlist"];

function readConfig(file) {
  const text = readFileSync(file, "utf8");
  const doc = parseDocument(text);
  // The parser's own message can quote a line of the file.
  if (doc.errors.length) throw new Error(`${file} has a YAML error. Run pnpm config:check`);
  return { text, value: doc.toJS() ?? {} };
}

/** The text of the config with the two entries added, and nothing else changed. */
function withPins({ text, value }, pins) {
  const list = value.composer.assets?.allowlist ?? [];
  const doc = parseDocument(text);
  if (list.length) for (const pin of pins) doc.addIn(LIST, doc.createNode(pin));
  else doc.setIn(LIST, doc.createNode(pins));
  const next = doc.toString({ lineWidth: 0 });
  const planned = structuredClone(value);
  planned.composer.assets = { ...planned.composer.assets, allowlist: [...list, ...pins] };
  if (!isDeepStrictEqual(parseDocument(next).toJS(), planned)) throw new Error("the entries cannot be added to config.yaml without another change");
  return next;
}

/** Asks Cockpit on this machine. No error carries the token or the body of an answer. */
function cockpitOf(config) {
  const c = config.registry?.cockpit;
  if (c?.enabled !== true) throw new Error("registry.cockpit.enabled is not true, so the Plane does not read Cockpit");
  let url;
  try { url = new URL(c.baseUrl ?? "http://127.0.0.1:8787"); } catch { throw new Error("registry.cockpit.baseUrl is not a URL"); }
  if (url.protocol !== "http:" || !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)) throw new Error("registry.cockpit.baseUrl is not on this machine");
  if (typeof c.tokenPath !== "string" || !existsSync(c.tokenPath)) throw new Error("there is no Cockpit token at registry.cockpit.tokenPath");
  const token = readFileSync(c.tokenPath, "utf8").trim();
  if (!/^[\x21-\x7e]+$/.test(token)) throw new Error("the Cockpit token file does not hold one plain token");
  const ask = async (what, init) => {
    let res;
    try {
      res = await fetch(new URL(what, url), { redirect: "error", signal: AbortSignal.timeout(30_000), ...init });
    } catch (err) {
      throw new Error(`Cockpit did not answer ${what} (${err.cause?.code ?? err.name})`);
    }
    if (!res.ok) throw new Error(`Cockpit answered ${what} with ${res.status}`);
    return res.json().catch(() => { throw new Error(`Cockpit answered ${what} with something that is not JSON`); });
  };
  return {
    offers: () => ask("/api/installed-agents"),
    assets: async () => (await ask("/api/v1/registry/assets", { headers: { authorization: `Bearer ${token}` } })).assets,
    install: (id, digest) => ask(`/api/installed-agents/${id}/install`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ digest }) }),
  };
}

async function main(argv) {
  const apply = argv.includes("--apply");
  const { agent: id } = options(argv.filter((a) => a !== "--apply"), ["agent"]);
  const ids = [`installed.skill:${id}`, `installed.${id}.server`];

  // 1. Every check. Nothing changes here.
  const digest = approvalOf(readFileSync(path.join(root, RELEASES_FILE), "utf8"), id)?.packageDigest;
  if (!digest) throw new Error(`this Plane has no approval for ${id}. It comes with a pull request that itay merges, and an upgrade of the Plane`);
  const workspace = process.env.AGENT_PLANE_WORKSPACE ?? "personal";
  if (!/^[a-z0-9][a-z0-9-_]*$/i.test(workspace)) throw new Error("AGENT_PLANE_WORKSPACE is not a valid name");
  const named = path.join(process.env.AGENT_PLANE_HOME ?? path.join(homedir(), ".agent-plane"), workspace, "config.yaml");
  if (!existsSync(named)) throw new Error(`there is no ${named}`);
  const file = realpathSync(named);
  const before = readConfig(file);
  if (before.value.composer?.enabled !== true) throw new Error("composer.enabled is not true, so no installed agent can be attached");
  const list = before.value.composer.assets?.allowlist ?? [];
  if (!Array.isArray(list)) throw new Error(`${LIST.join(".")} is not a list. Run pnpm config:check`);
  const cockpit = cockpitOf(before.value);
  const offer = (await cockpit.offers()).find((e) => e.manifest?.id === id);
  if (!offer) throw new Error(`Cockpit does not offer ${id}. Update Cockpit, or, if an older ${id} is installed, update it by hand after a copy of its store`);
  if (offer.digest !== digest) throw new Error(`Cockpit offers ${offer.digest}, and the approval is for ${digest}`);
  const pinned = list.filter((e) => ids.includes(e?.id));
  // Installed with no entry at all is a run of this script that stopped halfway: only the entries are missing.
  const halfway = offer.enabled === true && !pinned.length;
  if (offer.enabled !== null && !halfway) throw new Error(`${id} is already installed${offer.enabled ? "" : ", and turned off"}. Updating an installed agent is a later stage`);
  if (pinned.length) throw new Error(`${file} already has an entry for ${id}, and Cockpit has not installed it. Take the entry out first`);
  accessSync(file, constants.R_OK | constants.W_OK);
  accessSync(path.dirname(file), constants.W_OK);
  withPins(before, ids.map((asset) => ({ id: asset, digest }))); // A rehearsal, so that it cannot fail after the install.
  await cockpit.assets(); // The token works, before anything is installed.

  console.log(`${id}: approved, offered by Cockpit at ${digest}, ${halfway ? "installed there, with no entry in config.yaml" : "not installed"}.`);
  if (!apply) {
    console.log(`Nothing was changed. With --apply:\n${halfway ? "" : `  - install ${id} in Cockpit\n`}  - keep a dated copy of ${file}\n  - add ${ids.join(" and ")} to ${LIST.join(".")}`);
    return;
  }

  // 2. The change.
  if (!halfway) await cockpit.install(id, digest);
  const left = `${id} is installed in Cockpit, and config.yaml was not changed, so the Plane does not use it`;
  try {
    const assets = await cockpit.assets();
    const pins = ids.map((asset) => {
      const a = assets.find((x) => x.id === asset);
      if (!a?.enabled || a.installedAgent?.packageDigest !== digest || !/^sha256:[0-9a-f]{64}$/.test(a.digest)) throw new Error(`${asset} is not in Cockpit's registry, enabled, at the approved package`);
      return { id: asset, digest: a.digest };
    });
    if (readConfig(file).text !== before.text) throw new Error("config.yaml changed while this ran");
    const next = withPins(before, pins);

    const copy = `${file}.${new Date().toISOString().replace(/[:.]/g, "-")}`;
    copyFileSync(file, copy, constants.COPYFILE_EXCL);
    const mode = statSync(file).mode & 0o777;
    chmodSync(copy, mode);
    const temporary = `${copy}.new`;
    writeFileSync(temporary, next, { mode: 0o600, flag: "wx" });
    chmodSync(temporary, mode);
    renameSync(temporary, file);
    console.log(`Done. ${id} is installed, and ${LIST.join(".")} has two more entries:\n${pins.map((p) => `  ${p.id}  ${p.digest}`).join("\n")}
The file before: ${copy}
Not done yet, and not by this script:
  1. pnpm config:check
  2. when no mission is running, restart the Plane: systemctl --user restart agent-plane-operator.service
To go back: cp ${copy} ${file}, then restart the Plane.`);
  } catch (err) {
    throw new Error(`${err.message}. ${left}. Run this again to finish`, { cause: err });
  }
}

main(process.argv.slice(2)).catch((err) => {
  console.error(`STOPPED: ${err.message}`);
  process.exitCode = 1;
});
