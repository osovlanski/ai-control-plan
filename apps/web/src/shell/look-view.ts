/** What the pages say about a tool that Cockpit read where it is published. The check is a model's opinion, so nothing here calls a tool safe. */
import type { ToolLook } from "../api.js";
import { things } from "./health-view.js";

export type Ready = Extract<ToolLook, { state: "ready" }>;
type Why = Extract<ToolLook, { state: "none" }>["why"];

const NOTHING: Record<Why, string> = {
  "no-source": "Cockpit doesn’t know where it is published.",
  "not-supported": "It holds something that can’t be checked, like a program or a link to another place. Open its page to install it by hand.",
  "nothing-there": "Its page holds no skill to install. Open the page to see how it is used.",
  "too-big": "It is too big to check here. Open its page to install it by hand.",
  "taken": "A tool with this name is installed already. Look at it in Tools.",
  "unreadable": "Its page could not be read. Try again later.",
};
export const nothingText = (why: Why): string => NOTHING[why];

export function checkHeadline({ check }: Pick<Ready, "check">): string {
  if (!check) return "Nobody checked it.";
  if (!check.finished) return "The check did not finish.";
  return check.passed ? "The check found no reason to stop." : "The check says no.";
}
export function checkText({ check }: Pick<Ready, "check">): string {
  if (!check) return "The safety check is turned off in Cockpit.";
  if (!check.finished) return "It can’t be installed until it does. Try again in a while.";
  return [check.summary, `Score ${check.score} of 100. It needs ${check.needed}.`, ...(check.passed ? [] : ["It can’t be installed from here."])].filter(Boolean).join(" ");
}
export const canInstall = ({ check }: Pick<Ready, "check">): boolean => !check || check.passed;

/** What the press does, said before it is made. */
export function installFacts(look: Pick<Ready, "update" | "edited" | "runs" | "check">): string[] {
  return [
    look.update ? "Your agents use the new version from the next session." : "Your agents can use it from the next session.",
    ...(look.runs ? [`${things(look.runs, "file")} in it can run on your server.`] : []),
    ...(look.edited ? ["Your copy was changed by hand. Those changes go with the old version."] : []),
    ...(look.update ? ["The old version goes to the trash on your server."] : ["You can turn it off or remove it in Tools."]),
    look.check ? "The check is a model’s opinion, not a promise." : "Nobody checked it for safety.",
  ];
}
/** A folder by its last name, and the rest of its path for two of the same name. */
export const folderName = (path: string): string => path.split("/").at(-1) || "The whole repository";
