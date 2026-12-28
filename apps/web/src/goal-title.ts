/** How much of a goal a title shows. Longer ones break where a sentence or a word ends. */
const LONGEST = 90;
const SENTENCE = /[.!?…](?=\s)/g;

/**
 * A mission has no name of its own, only what was asked, and that can run to a page. As a title it is
 * its first line; a long one ends with its first sentence, else after its last whole word.
 * Whoever shows it keeps the full goal in reach: a tooltip, or the text under "Full request".
 */
export function goalTitle(goal: string): string {
  const line = goal.trim().split(/\r?\n/, 1)[0]!.replace(/^#{1,6}\s+/, "").trim();
  if (line.length <= LONGEST) return line;
  for (const end of line.matchAll(SENTENCE)) {
    if (end.index >= LONGEST) break;
    // A short opening ("Hi.", "v2.") names nothing.
    if (end.index >= 20) return line.slice(0, end.index).trim();
  }
  const cut = line.slice(0, LONGEST);
  const space = cut.lastIndexOf(" ");
  return `${(space > LONGEST / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:([{·-]+$/, "")}…`;
}
