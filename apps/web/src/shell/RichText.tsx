import { Fragment, useState, type ReactNode } from "react";

const BULLET = /^\s*[-*•]\s+/;
const NUMBERED = /^\s*\d+[.)]\s+/;
const HEADING = /^#{1,4}\s+/;

/**
 * Chat text, drawn as a modern chat does: paragraphs, lists, headings, fenced code, inline `code` and
 * **bold**. Built as React elements only (never innerHTML), so agent text can never inject markup.
 * Anything it does not recognise stays plain text.
 * Each paragraph and list takes its direction from its own first letter, so a Hebrew answer reads right to
 * left next to an English one. Code always reads left to right.
 */
export function RichText({ text, className }: { text: string; className?: string }) {
  return <div className={className ? `rich-text ${className}` : "rich-text"}>{blocks(text)}</div>;
}

type Block = { kind: "code"; lang: string; body: string } | { kind: "text"; body: string };

/** Fenced code first, so nothing inside a fence is read as a list or heading. */
export function splitFences(text: string): Block[] {
  const out: Block[] = [];
  const fence = /```([\w+-]*)[^\n]*\n([\s\S]*?)(?:```|$)/g;
  let at = 0;
  for (let m = fence.exec(text); m; m = fence.exec(text)) {
    if (m.index > at) out.push({ kind: "text", body: text.slice(at, m.index) });
    out.push({ kind: "code", lang: m[1] ?? "", body: (m[2] ?? "").replace(/\n$/, "") });
    at = fence.lastIndex;
  }
  if (at < text.length) out.push({ kind: "text", body: text.slice(at) });
  return out;
}

function blocks(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  splitFences(text).forEach((b, i) => {
    if (b.kind === "code") { nodes.push(<pre key={`c${i}`} className="rich-code" dir="ltr"><code>{b.body}</code></pre>); return; }
    b.body.split(/\n{2,}/).forEach((para, j) => {
      // Consecutive list lines become one list, so "Next steps:" followed by "- a" / "- b" reads as a lead and a list.
      const lines = para.split("\n").filter(l => l.trim().length);
      let run: { kind: "ul" | "ol" | "p"; lines: string[] } | null = null;
      const groups: Array<{ kind: "ul" | "ol" | "p"; lines: string[] }> = [];
      for (const l of lines) {
        const kind = BULLET.test(l) ? "ul" : NUMBERED.test(l) ? "ol" : "p";
        if (!run || run.kind !== kind) { run = { kind, lines: [] }; groups.push(run); }
        run.lines.push(l);
      }
      groups.forEach((g, k) => {
        const key = `t${i}-${j}-${k}`;
        if (g.kind === "ul") nodes.push(<ul key={key} dir="auto">{g.lines.map((l, n) => <li key={n}>{inline(l.replace(BULLET, ""))}</li>)}</ul>);
        else if (g.kind === "ol") nodes.push(<ol key={key} dir="auto">{g.lines.map((l, n) => <li key={n}>{inline(l.replace(NUMBERED, ""))}</li>)}</ol>);
        else if (g.lines.length === 1 && HEADING.test(g.lines[0]!)) nodes.push(<p key={key} dir="auto" className="rich-heading">{inline(g.lines[0]!.replace(HEADING, ""))}</p>);
        else nodes.push(<p key={key} dir="auto">{g.lines.map((l, n) => <Fragment key={n}>{n > 0 && <br />}{inline(l)}</Fragment>)}</p>);
      });
    });
  });
  return nodes;
}

/** `code` and **bold**; everything else is literal. */
export function inline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  const token = /`([^`\n]+)`|\*\*([^*\n]+)\*\*/g;
  let at = 0;
  for (let m = token.exec(text); m; m = token.exec(text)) {
    if (m.index > at) out.push(text.slice(at, m.index));
    out.push(m[1] !== undefined ? <code key={m.index} dir="ltr">{m[1]}</code> : <strong key={m.index}>{m[2]}</strong>);
    at = token.lastIndex;
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}

const FOLD_AT = 360;

/** Where a request turns into data: the first `{` or `[` that starts a JSON value, if what follows parses or is long. */
export function splitRequest(text: string): { lead: string; data: string | null } {
  const start = text.search(/[[{]\s*["{[]/);
  if (start < 0) return { lead: text, data: null };
  const data = text.slice(start).trim();
  if (data.length < 80) return { lead: text, data: null };
  return { lead: text.slice(0, start).trim(), data };
}

const size = (s: string) => {
  const bytes = new TextEncoder().encode(s).length;
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
};

/**
 * What you asked, as a chat bubble. A request that carries a JSON payload shows its plain-language lead and
 * a three-line preview of the data; any other long request is clamped. Both open in place.
 */
export function FoldedRequest({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const { lead, data } = splitRequest(text);
  if (data) return <div className="chat-request">
    {lead && <p dir="auto">{lead}</p>}
    <pre className={open ? "chat-request-data is-open" : "chat-request-data"} dir="ltr"><code>{data}</code></pre>
    <button type="button" className="chat-fold" aria-expanded={open} onClick={() => setOpen(!open)}>
      {open ? "Show less" : `Show full request · JSON, ${size(data)}`}</button>
  </div>;
  const long = text.length > FOLD_AT;
  return <div className="chat-request">
    <p dir="auto" className={long && !open ? "chat-request-clamp" : undefined}>{text}</p>
    {long && <button type="button" className="chat-fold" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Show less" : "Show more"}</button>}
  </div>;
}

/** A one-letter mark per agent family, so a reply's author reads at a glance. */
export function agentInitial(assistantId: string | null | undefined): string {
  const id = (assistantId ?? "").toLowerCase();
  if (id.includes("claude") || id.includes("anthropic")) return "C";
  if (id.includes("codex") || id.includes("openai") || id.includes("gpt")) return "X";
  if (id.includes("cursor")) return "Cu";
  if (id.includes("gemini")) return "G";
  return id ? id[0]!.toUpperCase() : "A";
}
