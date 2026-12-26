/** How much of the end of a command's output, or of one file's diff, an event keeps. The chat shows it; the run itself has all of it. */
export const KEPT_TEXT = 4_000;

/**
 * Part of a long text, cut only between lines. The plane redacts an event after this, and its rules read a whole line
 * (`API_TOKEN=…`), so half a line could keep a value whose name was cut away. A single line that is too long keeps its
 * start, name first.
 */
export function keptText(text: string, keep: "start" | "end", max = KEPT_TEXT): string {
  if (text.length <= max) return text;
  const lines = text.split("\n");
  const kept: string[] = [];
  let size = 0;
  while (lines.length) {
    const line = keep === "end" ? lines.at(-1)! : lines[0]!;
    if (size + line.length + 1 > max) break;
    if (keep === "end") { lines.pop(); kept.unshift(line); } else { lines.shift(); kept.push(line); }
    size += line.length + 1;
  }
  if (!kept.some((line) => line.trim())) return `${(keep === "end" ? lines.at(-1)! : lines[0]!).slice(0, max)}…`;
  return keep === "end" ? `…\n${kept.join("\n")}` : `${kept.join("\n")}\n…`;
}

/** How much of the start of a long output is kept too: a command often prints its first result there and its checks after. */
const KEPT_START = 2_000;

/** A command's output: whole when it fits, otherwise its first and last lines with the number of lines left out between them. */
export function keptOutput(text: string): string {
  if (text.length <= KEPT_START + KEPT_TEXT) return text;
  const start = keptText(text, "start", KEPT_START), end = keptText(text, "end");
  // A single line longer than its share: the cut inside it is marked already, and counting lines says nothing.
  if (!start.endsWith("\n…") || !end.startsWith("…\n")) return `${start}\n${end}`;
  const head = start.slice(0, -2), tail = end.slice(2);
  const left = text.slice(head.length, text.length - tail.length).split("\n").length - 2;
  return `${head}\n… ${left} lines left out …\n${tail}`;
}

/** The text of a tool result, which a provider sends as a string or as content blocks. Images and other blocks are left out. */
export function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap((b: { type?: unknown; text?: unknown } | null) => b?.type === "text" && typeof b.text === "string" ? [b.text] : []).join("\n");
}
