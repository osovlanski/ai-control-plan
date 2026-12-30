import type { ReactNode } from "react";

export interface TableData { head: string[]; rows: string[][]; align: Array<"left" | "right" | "center" | undefined> }

/** The cells of one row: `\|` is a bar inside a cell. */
function cells(line: string): string[] {
  const bare = line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "");
  return bare.split(/(?<!\\)\|/).map(c => c.trim().replace(/\\\|/g, "|"));
}
const hasBar = (line: string) => /(?<!\\)\|/.test(line);

/**
 * The pipe table that starts at a line, and the lines it takes. It needs its whole header and a separator row with as
 * many columns, so an answer that is still arriving never shows half a table. A row with more cells than the header
 * means the bars are not what they seem: then it is no table, and nothing the agent wrote is dropped.
 */
export function readTable(lines: string[], at: number): { table: TableData; length: number } | null {
  const [header, rule] = [lines[at], lines[at + 1]];
  if (!header || !rule || !hasBar(header) || !hasBar(rule)) return null;
  const head = cells(header), marks = cells(rule);
  if (head.length !== marks.length || !marks.every(m => /^:?-+:?$/.test(m))) return null;
  const rows: string[][] = [];
  let end = at + 2;
  for (; end < lines.length && hasBar(lines[end]!); end++) {
    const row = cells(lines[end]!);
    if (row.length > head.length) return null;
    rows.push([...row, ...Array<string>(head.length - row.length).fill("")]);
  }
  const align = marks.map((m, i) => m.endsWith(":") ? (m.startsWith(":") ? "center" as const : "right" as const)
    : m.startsWith(":") ? "left" as const : isNumeric(rows.map(r => r[i]!)) ? "right" as const : undefined);
  return { table: { head, rows, align }, length: end - at };
}

/** A cell's number with the sign or unit around it, such as "1,204", "87%", "$12.50" or "14 min". */
export function cellNumber(cell: string): { value: number; unit: string } | null {
  const [, minus, before, digits, after] = /^([-+−]?)\s?([$€£₪¥]?)\s?(\d+(?:\.\d+)?|\d{1,3}(?:,\d{3})+(?:\.\d+)?)\s?(%|[$€£₪¥]|[\p{L}µ°/"״׳']{1,12}\.?)?$/u.exec(cell.replace(/[*`]/g, "").trim()) ?? [];
  if (!digits || (before && after)) return null;
  const value = Number(digits.replace(/,/g, ""));
  return { value: minus === "-" || minus === "−" ? -value : value, unit: before || after || "" };
}
const isNumeric = (column: string[]) => {
  const said = column.filter(c => c && !/^(?:[-–—]|n\/a)$/i.test(c));
  return said.length > 0 && said.every(c => cellNumber(c));
};

/** The order of the columns follows the first letter of the header, or of the rows when the header has none. */
const direction = ({ head, rows }: TableData) => {
  const [first] = /\p{L}/u.exec([...head, ...rows.flat()].join(" ")) ?? [];
  return first && /[\p{Script=Hebrew}\p{Script=Arabic}]/u.test(first) ? "rtl" : "ltr";
};

export function RichTable({ table, inline }: { table: TableData; inline: (text: string) => ReactNode }) {
  const side = (i: number) => table.align[i] ? `is-${table.align[i]}` : undefined;
  return <div className="rich-table" role="region" aria-label="Table" tabIndex={0} dir={direction(table)}>
    <table>
      <thead><tr>{table.head.map((c, i) => <th key={i} scope="col" dir="auto" className={side(i)}>{inline(c)}</th>)}</tr></thead>
      <tbody>{table.rows.map((r, n) => <tr key={n}>{r.map((c, i) => <td key={i} dir="auto" className={side(i)}>{inline(c)}</td>)}</tr>)}</tbody>
    </table>
  </div>;
}
