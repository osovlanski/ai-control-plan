/**
 * What the Agents page says about how much an agent has left. Every number here is a reading the plane serves
 * (`quotaObservations`), shown with its age. The plane alone decides who can take a mission. A window with no
 * reading, or one that filled up again after its reading, has no level: it is never drawn as empty or as full.
 */
import type { Assistant, AssistantLifecycle, RuntimeCatalog } from "../api.js";
import { agentStanding, shownStanding, type Chip } from "./runtime-registry.js";

/** `left` is null once the window filled up again: the old number is over and nobody read the new one. */
export interface QuotaWindow { id: string; name: string; left: number | null; resetsAt?: string; readAt?: string }
export interface Room { windows: QuotaWindow[]; /** The tightest window with a reading. */ tightest: QuotaWindow | null; /** Read a while ago. */ old: boolean }

/** The plane counts a reading as current for 15 minutes (`QuotaProjection`). Older ones say when they were read. */
const CURRENT_MS = 15 * 60_000;
const DAY_MS = 86_400_000;

const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** The provider's own window id in plain words. An id we do not know is shown as it is. */
export function windowName(id: string): string {
  if (id === "five_hour") return "5 hours";
  if (id === "seven_day") return "Week";
  if (id.startsWith("seven_day_")) return `Week, ${sentence(id.slice(10).replace(/_/g, " "))}`;
  const slot = /^(.*)\.(primary|secondary)$/.exec(id);
  if (slot) return `${slot[2] === "primary" ? "Main" : "Second"} limit${slot[1] === "codex" ? "" : `, ${slot[1]}`}`;
  return sentence(id.replace(/_/g, " "));
}

/** "at 17:10" today, "on Tuesday at 09:00" within a week, a date after that. */
export function whenText(iso: string, now = Date.now()): string {
  const at = new Date(iso);
  const time = at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (at.toDateString() === new Date(now).toDateString()) return `at ${time}`;
  if (Math.abs(at.getTime() - now) < 6 * DAY_MS) return `on ${at.toLocaleDateString([], { weekday: "long" })} at ${time}`;
  return `on ${at.toLocaleDateString([], { day: "numeric", month: "short" })}`;
}

export function agoText(iso: string, now = Date.now()): string {
  const minutes = Math.max(0, Math.round((now - Date.parse(iso)) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 120) return `${minutes} min ago`;
  return minutes < 2880 ? `${Math.round(minutes / 60)} h ago` : `${Math.round(minutes / 1440)} days ago`;
}

export function agentRoom(assistant: Pick<Assistant, "manifest" | "quotaObservations">, now = Date.now()): Room {
  const core = assistant.manifest?.core;
  const account = core?.auth.account;
  // A plane from before 2.10 serves only the manifest's own copy, without the time of the reading.
  const served = assistant.quotaObservations
    ?? (core?.limits ?? []).map((l) => ({ scope: { bucket: l.window }, usedPercent: l.usedPercent, resetsAt: l.resetsAt, observedAt: undefined }));
  const newest = new Map<string, (typeof served)[number]>();
  for (const reading of served) {
    const id = reading.scope.bucket ?? "limit";
    if (!Number.isFinite(reading.usedPercent)) continue;
    // Another account's limits say nothing about the one signed in now.
    if (account && "account" in reading.scope && reading.scope.account && reading.scope.account !== account) continue;
    const other = newest.get(id);
    if (!other || (reading.observedAt ?? "") > (other.observedAt ?? "")) newest.set(id, reading);
  }
  const windows = [...newest].flatMap(([id, r]): QuotaWindow[] => {
    const reset = r.resetsAt ? Date.parse(r.resetsAt) : Number.NaN;
    const age = r.observedAt ? now - Date.parse(r.observedAt) : 0;
    const over = Number.isFinite(reset) ? reset <= now : age > CURRENT_MS;
    // A window that filled up again long ago is history, not news.
    if (over && now - (Number.isFinite(reset) ? reset : now - age) > DAY_MS) return [];
    const used = r.usedPercent!;
    const left = over ? null : used >= 100 ? 0 : Math.min(100, Math.max(1, Math.round(100 - used)));
    return [{ id, name: windowName(id), left, ...(r.resetsAt ? { resetsAt: r.resetsAt } : {}), ...(r.observedAt ? { readAt: r.observedAt } : {}) }];
  }).sort((a, b) => (a.resetsAt ?? "9").localeCompare(b.resetsAt ?? "9"));
  const tightest = windows.reduce<QuotaWindow | null>((worst, w) => (w.left !== null && (!worst || w.left < worst.left!) ? w : worst), null);
  return { windows, tightest, old: !!tightest?.readAt && now - Date.parse(tightest.readAt) > CURRENT_MS };
}

/** The same line the old quota label drew at 80% used. */
export const runningLow = (left: number) => left <= 20;

/** The few words under a vessel. The plane's standing comes first: what an agent has left does not matter when it is off. */
export function vesselWords(standing: Pick<Chip, "label" | "tone">, room: Room, restingUntil?: string): Pick<Chip, "label" | "tone"> {
  if (standing.label === "Disabled") return { label: "Routing off", tone: "muted" };
  if (standing.label === "Not ready") return standing;
  if (restingUntil) return { label: `Resting until ${new Date(restingUntil).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`, tone: "warn" };
  const left = room.tightest?.left;
  if (left === undefined || left === null) return { label: "No reading", tone: "muted" };
  if (left === 0) return { label: "Nothing left", tone: "danger" };
  return { label: `${left}% left`, tone: runningLow(left) ? "warn" : "muted" };
}

const WORDS = ["No", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine"];
const count = (n: number, one: string, many: string) => `${WORDS[n] ?? n} ${n === 1 ? one : many}`;

export interface Seat { name: string; /** The plane's standing word, "Ready" only when nothing holds it. */ standing: string; room: Room }

/** The page's one sentence. It compares only current readings, and a failed read never says who is free. */
export function agentsHeadline({ loaded, read, cooldownsRead, seats }: { loaded: boolean; read: boolean; cooldownsRead: boolean; seats: readonly Seat[] }): string {
  if (!loaded) return "Reading agents…";
  if (!read) return "Agents can't be read.";
  if (!seats.length) return "No agents yet.";
  if (!cooldownsRead) return "Who is free can't be read.";
  // "Enabled" is all an older plane says. It is not "Ready", and it is not a no either.
  if (seats.some((s) => s.standing === "Enabled")) return `${count(seats.length, "agent", "agents")}.`;
  const standing = seats.filter((s) => s.standing === "Ready");
  if (!standing.length) return "No agent is ready now.";
  // An agent that has used up a limit passes the plane's checks, but it can't work: it is not one of the ready ones.
  const ready = standing.filter((s) => s.room.tightest?.left !== 0);
  if (!ready.length) return standing.length === 1 ? `${standing[0]!.name} has nothing left.` : "Nothing is left right now.";
  const current = ready.filter((s) => s.room.tightest?.left && !s.room.old).sort((a, b) => b.room.tightest!.left! - a.room.tightest!.left!);
  const [best, next] = current;
  if (best && !next) return `${best.name} has ${best.room.tightest!.left}% left.`;
  if (best && next && best.room.tightest!.left! > next.room.tightest!.left!) return `${best.name} has the most room.`;
  return ready.length === 1 ? `${ready[0]!.name} is ready.` : `${count(ready.length, "agent is", "agents are")} ready.`;
}

/** What the sentence leaves out: agents with no level, so a missing one is not read as empty. */
export function silentText(seats: readonly Seat[]): string {
  const silent = seats.filter((s) => !s.room.tightest).length;
  return silent ? `${count(silent, "agent has", "agents have")} no reading of what is left.` : "";
}

/** Who has used up a limit, and until when. The sentence leaves them out, so this line says where they are. */
export function spentText(seats: readonly Seat[], now = Date.now()): string {
  return seats.filter((s) => s.standing === "Ready" && s.room.tightest?.left === 0)
    .map((s) => `${s.name} has nothing left${s.room.tightest!.resetsAt ? `, and fills up again ${whenText(s.room.tightest!.resetsAt, now)}` : ""}.`).join(" ");
}

/**
 * The agents that can work, and the ones nobody signed in to. An agent in the config with no sign-in can't take a
 * mission, so it gets no glass: the Agents page names it in one line, and Settings leaves it out. When none is
 * signed in they all keep their glass, because then that is the news.
 */
export function splitSeats<T extends { a: Pick<Assistant, "lifecycle"> }>(seats: readonly T[]): { working: T[]; signedOut: T[] } {
  const out = (s: T) => s.a.lifecycle?.auth.state === "missing";
  return seats.every(out) ? { working: [...seats], signedOut: [] } : { working: seats.filter((s) => !out(s)), signedOut: seats.filter(out) };
}

/** Names from the plane's catalogue. Two agents of one kind keep their ids, so they can be told apart. */
export function agentNames(assistants: ReadonlyArray<Pick<Assistant, "id" | "provider">>, labels: ReadonlyMap<string, string>): Map<string, string> {
  return new Map(assistants.map((a) => {
    const label = labels.get(a.provider);
    const twin = assistants.some((b) => b.id !== a.id && b.provider === a.provider);
    return [a.id, !label ? a.id : twin && a.id.toLowerCase() !== label.toLowerCase() ? `${label}, ${a.id}` : label];
  }));
}

export interface Cooldown { assistantId: string; reason: string; until: string }
/** Every agent as it is drawn: its glass, its name, its standing and the words under it. The Agents page and Settings share it. */
export function agentSeats(assistants: readonly Assistant[], cooldowns: readonly Cooldown[], catalog: RuntimeCatalog | null, now = Date.now()) {
  const names = agentNames(assistants, new Map((catalog?.runtimes ?? []).map((r) => [r.provider, r.label])));
  return assistants.map((a) => {
    const cooldown = cooldowns.find((c) => c.assistantId === a.id && Date.parse(c.until) > now);
    const standing = shownStanding(agentStanding(a.lifecycle, a.enabled), !!cooldown);
    const room = agentRoom(a, now);
    return { a, cooldown, standing, room, name: names.get(a.id) ?? a.id, words: vesselWords(standing, room, cooldown?.until) };
  });
}

export type LinkState = "ok" | "bad" | "wait" | "none";
export interface ChainLink { key: string; label: string; note?: string; state: LinkState }

/** The checks before an agent can take a mission, in order. Each one says only what the plane recorded. */
export function agentChain(lifecycle: AssistantLifecycle, now = Date.now()): ChainLink[] {
  const { installed, auth, conformance, enablement } = lifecycle;
  const test: Record<typeof conformance.state, [string, LinkState]> = {
    pass: ["Tested", "ok"], fail: ["Test failed", "bad"], stale: ["Test is out of date", "wait"], "not-run": ["Not tested", "none"],
  };
  const signIn: Record<typeof auth.state, [string, LinkState]> = {
    ok: ["Signed in", "ok"], expired: ["Sign-in expired", "bad"], missing: ["Not signed in", "bad"], unknown: ["Sign-in unknown", "none"],
  };
  const setup: Record<typeof installed.state, [string, LinkState]> = {
    present: ["Installed", "ok"], "in-process": ["Built in", "ok"], missing: ["Not installed", "bad"], unknown: ["Not checked yet", "none"],
  };
  const link = (key: string, [label, state]: [string, LinkState] = ["Unknown", "none"], note?: string): ChainLink => ({ key, label, state, ...(note ? { note } : {}) });
  return [
    link("installed", setup[installed.state], installed.version),
    link("auth", signIn[auth.state]),
    link("test", test[conformance.state], conformance.checkedAt && conformance.state !== "not-run" ? agoText(conformance.checkedAt, now) : undefined),
    link("routing", enablement.effective ? ["Routing on", "ok"] : ["Routing off", "none"], enablement.effective ? undefined : enablement.operator === "disabled" ? "by you" : "in config"),
  ];
}
