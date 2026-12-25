import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { readTheme, resolveTheme, THEME_KEY, THEMES } from "./theme.js";

const file = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const css = file("./styles/themes.css");

type Rgb = [number, number, number];
/** `#rrggbb` or `rgba(r, g, b, a)`, drawn over `under`. */
function paint(value: string, under: Rgb = [0, 0, 0]): Rgb {
  const hex = /^#([0-9a-f]{6})$/.exec(value);
  if (hex) return [0, 2, 4].map(i => parseInt(hex[1]!.slice(i, i + 2), 16)) as Rgb;
  const [r, g, b, a] = /^rgba\((.+)\)$/.exec(value)![1]!.split(",").map(Number) as [number, number, number, number];
  return mix(under, [r, g, b], a);
}
const mix = (a: Rgb, b: Rgb, t: number) => a.map((x, i) => x * (1 - t) + b[i]! * t) as Rgb;
function luminance(c: Rgb) {
  const [r, g, b] = c.map(v => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4)) as Rgb;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a: Rgb, b: Rgb) {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}
function values(theme: string) {
  const block = new RegExp(`\\[data-theme="${theme}"\\] \\{([^}]+)\\}`).exec(css)![1]!;
  return Object.fromEntries([...block.matchAll(/--([\w-]+): ([^;]+);/g)].map(m => [m[1]!, m[2]!]));
}

describe("colour themes", () => {
  it.each(THEMES.map(t => t.key))("%s reads on every background it is used on", theme => {
    const v = values(theme);
    const over = (base: Rgb) => [base, paint(v["surface"]!, base), paint(v["surface-2"]!, base)];
    const grounds = [...["bg-0", "bg-1", "bg-2", "bg-rail"].flatMap(k => over(paint(v[k]!))), paint(v["surface-solid"]!)];
    const all = [...grounds, ...over(paint(v["scene-glow"]!))];
    const worst = (key: string, on: Rgb[]) => Math.min(...on.map(g => contrast(paint(v[key]!), g)));
    for (const key of ["text", "text-2", "text-3", "accent"]) expect(worst(key, all), key).toBeGreaterThanOrEqual(4.5);
    for (const key of Object.keys(v).filter(k => k.startsWith("tone-"))) {
      // A state also sits on a badge tinted 12% with its own colour.
      const badges = [paint(v["bg-0"]!), paint(v["surface-solid"]!)].map(g => mix(g, paint(v[key]!), 0.12));
      expect(worst(key, [...grounds, ...badges]), key).toBeGreaterThanOrEqual(4.5);
    }
    for (const key of ["status-running", "status-waiting", "status-failed"]) expect(worst(key, grounds), key).toBeGreaterThanOrEqual(4.5);
    expect(worst("status-idle", grounds)).toBeGreaterThanOrEqual(3); // only ever a dot
    expect(contrast(paint(v["accent-ink"]!), paint(v["accent"]!))).toBeGreaterThanOrEqual(4.5);
  });

  it("defines the same colours in every theme, and every fallback colour in each", () => {
    const names = THEMES.map(t => Object.keys(values(t.key)).sort());
    for (const n of names) expect(n).toEqual(names[0]);
    const fallback = file("./styles/tokens.css").split(":root {")[0]!;
    expect([...fallback.matchAll(/--([\w-]+):/g)].map(m => m[1]!).sort()).toEqual(names[0]);
  });

  it("keeps raw colours out of the page stylesheets", () => {
    const raw = /#[0-9a-f]{3,8}\b(?!\s*\d+%)|rgba?\(\s*\d/i;
    // tokens and themes hold the colours; orbital.css still draws the old Execution field in its own.
    const own = new Set(["tokens.css", "themes.css", "orbital.css"]);
    for (const name of readdirSync(new URL("./styles/", import.meta.url)).filter(n => n.endsWith(".css") && !own.has(n))) {
      const lines = file(`./styles/${name}`).split("\n").filter(line => raw.test(line));
      expect(lines, name).toEqual([]);
    }
  });
});

describe("theme choice", () => {
  const storage = (value: string | null) => ({ getItem: (key: string) => (key === THEME_KEY ? value : null) });

  it("reads a saved theme, and follows the device for anything else", () => {
    expect(readTheme(storage("ember"))).toBe("ember");
    for (const bad of [null, "", "device", "constructor", "ABYSS"]) expect(readTheme(storage(bad)), String(bad)).toBe("device");
    expect(readTheme({ getItem: () => { throw new Error("blocked"); } })).toBe("device");
    expect(readTheme(undefined)).toBe("device");
    expect(resolveTheme("device", true)).toBe("mist");
    expect(resolveTheme("device", false)).toBe("abyss");
    expect(resolveTheme("dawn", false)).toBe("dawn");
  });

  it("index.html sets the same theme and browser colour before the first paint", () => {
    const script = /<script>([\s\S]+?)<\/script>/.exec(file("../index.html"))![1]!;
    const run = (saved: string | null | Error, light: boolean) => {
      const set: Record<string, string> = {};
      const element = { setAttribute: (name: string, value: string) => { set[name] = value; } };
      new Function("localStorage", "matchMedia", "document", script)(
        { getItem: () => { if (saved instanceof Error) throw saved; return saved; } },
        () => ({ matches: light }), { documentElement: element, querySelector: () => element });
      return set;
    };
    for (const saved of [...THEMES.map(t => t.key), null, "device", "constructor", new Error("blocked")]) for (const light of [true, false]) {
      const theme = resolveTheme(readTheme({ getItem: () => { if (saved instanceof Error) throw saved; return saved; } }), light);
      const { background } = THEMES.find(t => t.key === theme)!;
      expect(run(saved, light)).toEqual({ "data-theme": theme, content: background });
      expect(values(theme)["bg-0"]).toBe(background);
    }
  });
});
