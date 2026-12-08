/**
 * aos-notifier: the long-running sidecar (setup/systemd/aos-notifier.service).
 *
 *   node --import tsx src/main.ts [--config <path>] [--once] [--test]
 *
 * --config defaults to $AOS_NOTIFIER_CONFIG, else ~/.config/aos/notifier.json (must be 0600).
 * --once   polls one time and exits (0 when every send worked, 1 otherwise).
 * --test   sends one test message through every sink and exits; reads nothing from the plane.
 *
 * Logs go to stdout (the journal under systemd): keys, rules and sink names only. No secret, topic
 * URL or task text is ever logged.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { loadConfig } from "./config.js";
import { pollOnce } from "./notifier.js";
import { planeReader, readNotifierSecret } from "./plane.js";
import { buildSinks, type Sink } from "./sinks.js";
import { readState, writeState } from "./state.js";

const log = (line: string) => process.stdout.write(`${new Date().toISOString()} ${line}\n`);

async function main(): Promise<number> {
  const { values } = parseArgs({ options: { config: { type: "string" }, once: { type: "boolean" }, test: { type: "boolean" }, help: { type: "boolean" } } });
  if (values.help) {
    process.stdout.write("usage: aos-notifier [--config <path>] [--once] [--test]\n");
    return 0;
  }
  const path = values.config ?? process.env.AOS_NOTIFIER_CONFIG ?? join(homedir(), ".config", "aos", "notifier.json");
  const config = loadConfig(path);
  const sinks: Sink[] = buildSinks(config.sinks);

  if (values.test) {
    let ok = true;
    for (const s of sinks) {
      try { await s.send({ title: "aos: notifier test", body: "This is a test message from aos-notifier.", priority: "default", tags: ["aos", "test"] }); log(`test sent via ${s.name}`); }
      catch (e) { ok = false; log(`test FAILED via ${s.name}: ${e instanceof Error ? e.message : String(e)}`); }
    }
    return ok ? 0 : 1;
  }

  // The secret is re-read every poll, so a rotation needs no restart.
  const plane = planeReader(config.plane.url, () => readNotifierSecret(config.plane.credentialFile).secret);
  readNotifierSecret(config.plane.credentialFile); // fail fast on a missing or over-privileged credential
  const state = readState(config.stateFile, new Date(), log);
  log(`aos-notifier started: ${sinks.length} sink(s) [${sinks.map((s) => s.name).join(", ")}], poll every ${config.pollSeconds}s`);

  let stopping = false;
  let wake: (() => void) | undefined;
  const stop = () => { stopping = true; wake?.(); };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);

  // `dirty` survives a failed write: the next poll writes again before it reads the plane, so a
  // recorded send reaches disk even when nothing new happens after it.
  let dirty = false;
  const persist = () => {
    dirty = true;
    try { writeState(config.stateFile, state); dirty = false; }
    catch (e) { log(`state write failed (will retry): ${e instanceof Error ? e.message : String(e)}`); }
  };

  for (;;) {
    let ok = true;
    try {
      if (dirty) persist();
      const r = await pollOnce({ plane, sinks, state, notify: config.notify, ...(config.webBaseUrl ? { webBaseUrl: config.webBaseUrl } : {}), now: () => new Date(), log, persist });
      ok = r.failed.length === 0 && !dirty;
    } catch (e) {
      ok = false;
      log(`poll failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (values.once) return ok ? 0 : 1;
    if (stopping) return 0;
    await new Promise<void>((resolve) => { wake = resolve; setTimeout(resolve, config.pollSeconds * 1000); });
    if (stopping) { log("aos-notifier stopping"); return 0; }
  }
}

main().then((code) => process.exit(code), (e: unknown) => {
  log(`aos-notifier: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(2);
});
