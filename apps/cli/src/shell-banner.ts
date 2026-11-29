import { createRequire } from "node:module";

const { version } = createRequire(import.meta.url)("../package.json") as { version: string };

// One character per terminal cell. The gorilla faces forward and holds the
// banana up to its mouth with the hand on the viewer's right.
const gorilla = [
  "     ggggg       ",
  "   gggllllgg     ",
  "  gggllklklgg    ",
  "  ggglmmmmmgg  y ",
  "  ggglmkkmlgg yy ",
  "   gggllmyyyyyy  ",
  "  ggggggggyygg   ",
  " ggglllllggggg   ",
  " ggglllllggg     ",
  "  ggggggggg      ",
];
const palette: Record<string, { color: number; glyph: string }> = {
  g: { color: 238, glyph: "▓" },
  l: { color: 246, glyph: "▒" },
  k: { color: 16, glyph: "█" },
  m: { color: 180, glyph: "░" },
  y: { color: 220, glyph: "◆" },
};

export function shellBanner(columns: number, color: boolean): string {
  const title = `Agentic OS v${version}`;
  const subtitle = "Mission shell";
  const compact = `${title}\n${subtitle}`;
  const width = gorilla[0]!.length;
  if (columns < width) return compact;
  const art = gorilla.map(row => [...row.padEnd(width)].map(pixel => {
    const entry = palette[pixel];
    if (!entry) return " ";
    return color ? `\x1b[38;5;${entry.color}m█\x1b[0m` : entry.glyph;
  }).join(""));
  if (columns < width + 3 + title.length) return `${compact}\n${art.map(line => line.trimEnd()).join("\n")}`;
  art[3] += `   ${title}`;
  art[4] += `   ${subtitle}`;
  return art.map(line => line.trimEnd()).join("\n");
}
