/**
 * The notifier's own config file. It holds the sink settings (an ntfy topic URL is itself a secret,
 * and SMTP needs a password), so it must be a regular file owned by this user with no group or
 * other bits (0600), the same rule the plane applies to its credential file.
 */
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";

export interface NtfySinkConfig {
  kind: "ntfy";
  name: string;
  /** https://<server>/<topic>. Plain http only to a loopback host (tests, a local relay). */
  topicUrl: string;
  /** Optional access token for a protected topic, sent as a bearer. */
  token?: string;
}

export interface SmtpSinkConfig {
  kind: "smtp";
  name: string;
  host: string;
  port: number;
  /** `tls`: implicit TLS (465). `starttls`: upgrade on 587. `none`: loopback hosts only. */
  security: "tls" | "starttls" | "none";
  username?: string;
  password?: string;
  from: string;
  to: string[];
}

export type SinkConfig = NtfySinkConfig | SmtpSinkConfig;

export interface NotifierConfig {
  plane: { url: string; credentialFile: string };
  pollSeconds: number;
  stateFile: string;
  /** Optional origin of the operator's Web UI; a message then carries `<webBaseUrl>/#/missions/<id>`. */
  webBaseUrl?: string;
  notify: { needsYou: boolean; morningReport: boolean };
  /** Minutes a task that re-enters `limit-paused` stays quiet after its last such message. 0 turns it off. Default 60. */
  limitPausedCooldownMinutes: number;
  sinks: SinkConfig[];
}

export class ConfigError extends Error {
  constructor(message: string) { super(message); this.name = "ConfigError"; }
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);
export const isLoopbackHost = (host: string): boolean => LOOPBACK.has(host.replace(/^\[|\]$/g, ""));

/**
 * The home directory, looked up only when a path needs it. Under `DynamicUser=` with no
 * nss-systemd there is no passwd entry, and `os.homedir()` throws ENOENT, so a config whose paths are
 * all absolute must never ask for it.
 */
export type HomeDir = string | (() => string);
const homeOf = (home: HomeDir): string => (typeof home === "function" ? home() : home);

/**
 * `~/x` is the home directory; `$CREDENTIALS_DIRECTORY/x` is the directory systemd fills from the
 * unit's `LoadCredential=` lines (setup/systemd/aos-notifier.service).
 */
export function expandHome(path: string, home: HomeDir = homedir, env: NodeJS.ProcessEnv = process.env): string {
  if (path.startsWith("$CREDENTIALS_DIRECTORY/")) {
    const dir = env.CREDENTIALS_DIRECTORY;
    if (!dir) throw new ConfigError("a path uses $CREDENTIALS_DIRECTORY, but it is not set (run under systemd with LoadCredential=)");
    return resolve(dir, path.slice("$CREDENTIALS_DIRECTORY/".length));
  }
  return path === "~" ? homeOf(home) : path.startsWith("~/") ? resolve(homeOf(home), path.slice(2)) : path;
}

/** True when `path`'s directory is the unit's `$CREDENTIALS_DIRECTORY` (compared after resolving links). */
function inCredentialsDirectory(path: string, env: NodeJS.ProcessEnv): boolean {
  const dir = env.CREDENTIALS_DIRECTORY;
  if (!dir || !isAbsolute(dir)) return false;
  try { return realpathSync(dirname(path)) === realpathSync(dir); } catch { return false; }
}

/**
 * Throws unless `path` is a regular file (not a symlink) with no group or other bits, owned by this
 * user or by root.
 *
 * One exception: a copy that systemd made under `$CREDENTIALS_DIRECTORY` (`LoadCredential=`). systemd
 * 255 writes those as root:root 0440 and grants the service user through an ACL, so the group bits
 * show the ACL mask, not a readable group. There the rule is: owned by root or this user, no write
 * bits, no other bits, and group bits only with the root group or this user's own group. The source file systemd copied from is
 * checked strictly, as root, by `--check-sources` (the unit's `ExecStartPre=+`).
 */
export function assertPrivateFile(path: string, what: string, env: NodeJS.ProcessEnv = process.env): void {
  const s = lstatSync(path);
  const uid = process.getuid?.();
  const owned = uid === undefined || s.uid === uid || s.uid === 0;
  if (s.isFile() && !s.isSymbolicLink() && owned) {
    if ((s.mode & 0o077) === 0) return;
    const gid = process.getgid?.();
    if (inCredentialsDirectory(path, env) && (s.mode & 0o222) === 0 && (s.mode & 0o007) === 0 && (s.gid === 0 || s.gid === gid)) return;
  }
  throw new ConfigError(`Unsafe ${what} ${path}: it must be a regular file you own; run: chmod 600 ${path}`);
}

/** Throws unless `path` is a real directory (not a symlink) owned by this user or root with no group or other bits. */
export function assertPrivateDirectory(path: string, what: string): void {
  const s = lstatSync(path);
  const uid = process.getuid?.();
  if (!s.isDirectory() || s.isSymbolicLink() || (uid !== undefined && s.uid !== uid && s.uid !== 0) || (s.mode & 0o077) !== 0) {
    throw new ConfigError(`Unsafe ${what} ${path}: it must be a directory you own; run: chmod 700 ${path}`);
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
function str(o: Record<string, unknown>, key: string, where: string): string {
  const v = o[key];
  if (typeof v !== "string" || v.trim() === "") throw new ConfigError(`${where}.${key} must be a non-empty string`);
  return v;
}
function optStr(o: Record<string, unknown>, key: string, where: string): string | undefined {
  return o[key] === undefined ? undefined : str(o, key, where);
}

function parseUrl(value: string, where: string): URL {
  try { return new URL(value); } catch { throw new ConfigError(`${where} is not a URL`); }
}

function parseSink(raw: unknown, index: number): SinkConfig {
  const where = `sinks[${index}]`;
  if (!isObject(raw)) throw new ConfigError(`${where} must be an object`);
  const name = optStr(raw, "name", where) ?? `${String(raw.kind)}-${index}`;
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(name)) throw new ConfigError(`${where}.name must match [A-Za-z0-9_-]{1,40}`);
  if (raw.kind === "ntfy") {
    const topicUrl = str(raw, "topicUrl", where);
    const url = parseUrl(topicUrl, `${where}.topicUrl`);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackHost(url.hostname))) {
      throw new ConfigError(`${where}.topicUrl must be https (plain http only to a loopback host)`);
    }
    if (url.username || url.password || url.search || url.hash || url.pathname.split("/").filter(Boolean).length === 0) {
      throw new ConfigError(`${where}.topicUrl must be <origin>/<topic> with no credentials, query or fragment`);
    }
    const token = optStr(raw, "token", where);
    return { kind: "ntfy", name, topicUrl: url.toString(), ...(token ? { token } : {}) };
  }
  if (raw.kind === "smtp") {
    const host = str(raw, "host", where);
    const port = raw.port;
    if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) throw new ConfigError(`${where}.port must be a port number`);
    const security = raw.security;
    if (security !== "tls" && security !== "starttls" && security !== "none") throw new ConfigError(`${where}.security must be tls, starttls or none`);
    if (security === "none" && !isLoopbackHost(host)) throw new ConfigError(`${where}.security none is allowed only to a loopback host`);
    const username = optStr(raw, "username", where);
    const password = optStr(raw, "password", where);
    if ((username === undefined) !== (password === undefined)) throw new ConfigError(`${where}: give both username and password, or neither`);
    if (security === "none" && username !== undefined) throw new ConfigError(`${where}: username and password need security tls or starttls; AUTH is never sent in plaintext`);
    const from = str(raw, "from", where);
    const to = raw.to;
    if (!Array.isArray(to) || to.length === 0 || !to.every((t) => typeof t === "string" && /^[^\s<>@]+@[^\s<>@]+$/.test(t))) {
      throw new ConfigError(`${where}.to must be a non-empty list of addresses`);
    }
    if (!/^[^\s<>@]+@[^\s<>@]+$/.test(from)) throw new ConfigError(`${where}.from must be an address`);
    return { kind: "smtp", name, host, port, security, ...(username ? { username, password: password! } : {}), from, to: to as string[] };
  }
  throw new ConfigError(`${where}.kind must be ntfy or smtp`);
}

export function parseConfig(raw: unknown, home: HomeDir = homedir, env: NodeJS.ProcessEnv = process.env): NotifierConfig {
  if (!isObject(raw)) throw new ConfigError("config must be a JSON object");
  const plane = raw.plane;
  if (!isObject(plane)) throw new ConfigError("plane must be an object");
  const planeUrl = parseUrl(str(plane, "url", "plane"), "plane.url");
  if (planeUrl.protocol !== "http:" || !isLoopbackHost(planeUrl.hostname) || planeUrl.pathname !== "/" || planeUrl.search || planeUrl.username) {
    throw new ConfigError("plane.url must be the plane's loopback origin, e.g. http://127.0.0.1:4176");
  }
  const credentialFile = expandHome(str(plane, "credentialFile", "plane"), home, env);
  if (!isAbsolute(credentialFile)) throw new ConfigError("plane.credentialFile must be an absolute path");
  const pollSeconds = raw.pollSeconds ?? 30;
  if (typeof pollSeconds !== "number" || !Number.isFinite(pollSeconds) || pollSeconds < 5 || pollSeconds > 3600) throw new ConfigError("pollSeconds must be between 5 and 3600");
  const stateFile = expandHome(str(raw, "stateFile", "config"), home, env);
  if (!isAbsolute(stateFile)) throw new ConfigError("stateFile must be an absolute path");
  const webBaseUrl = optStr(raw, "webBaseUrl", "config");
  if (webBaseUrl !== undefined) {
    const u = parseUrl(webBaseUrl, "webBaseUrl");
    if (!["http:", "https:"].includes(u.protocol) || u.username || u.password) throw new ConfigError("webBaseUrl must be an http(s) origin without credentials");
  }
  const notify = raw.notify === undefined ? {} : raw.notify;
  if (!isObject(notify)) throw new ConfigError("notify must be an object");
  for (const k of ["needsYou", "morningReport"]) if (notify[k] !== undefined && typeof notify[k] !== "boolean") throw new ConfigError(`notify.${k} must be true or false`);
  const cooldown = raw.limitPausedCooldownMinutes === undefined ? 60 : raw.limitPausedCooldownMinutes;
  if (typeof cooldown !== "number" || !Number.isFinite(cooldown) || cooldown < 0 || cooldown > 10080) throw new ConfigError("limitPausedCooldownMinutes must be between 0 and 10080 (0 turns it off)");
  if (!Array.isArray(raw.sinks) || raw.sinks.length === 0) throw new ConfigError("sinks must list at least one sink");
  const sinks = raw.sinks.map(parseSink);
  const names = new Set<string>();
  for (const s of sinks) { if (names.has(s.name)) throw new ConfigError(`duplicate sink name ${s.name}`); names.add(s.name); }
  return {
    plane: { url: planeUrl.origin, credentialFile },
    pollSeconds,
    stateFile,
    ...(webBaseUrl !== undefined ? { webBaseUrl: webBaseUrl.replace(/\/+$/, "") } : {}),
    notify: { needsYou: notify.needsYou !== false, morningReport: notify.morningReport !== false },
    limitPausedCooldownMinutes: cooldown,
    sinks,
  };
}

export function loadConfig(path: string, home: HomeDir = homedir, env: NodeJS.ProcessEnv = process.env): NotifierConfig {
  assertPrivateFile(path, "notifier config", env);
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(path, "utf8")); } catch {
    // Never append the parser's message: on Node 22 it quotes the text around the error, which in
    // this file is a password or a topic URL, and the journal would keep it.
    throw new ConfigError(`notifier config ${path} is not valid JSON (the parser's detail is withheld because it quotes file content)`);
  }
  return parseConfig(raw, home, env);
}
