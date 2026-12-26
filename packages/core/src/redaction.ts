import type { RedactionRule } from "./adapter.js";
import type { NormalizedEvent } from "./events.js";

export const REDACTED = "[REDACTED]";
const redactionLiterals = new Set<string>();
export function registerSecret(value: string): void {
  if (value) redactionLiterals.add(value);
}
export function redactSecrets(text: string): string {
  let result = text;
  for (const literal of redactionLiterals) result = result.split(literal).join(REDACTED);
  return result;
}
/**
 * What a rule matches is replaced whole, except the parts it names `pre` and `post`: the name in front of a value
 * stays, so a reader still sees what was there. Text is redacted more than once on its way (event, status line,
 * handoff), so a rule must be safe to run on its own result. Repeats are bounded, so long output stays cheap.
 */
export const DEFAULT_REDACTION_RULES: RedactionRule[] = [
  // Adapters keep only a part of a long output, so a key block may have lost its first or its last line.
  { name: "private key block", pattern: "-----BEGIN [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----[\\s\\S]*?(?:-----END [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----|(?![\\s\\S]))" },
  { name: "end of a private key block", pattern: "(?:^[^\\S\\n]*[A-Za-z0-9+\\/=]+[^\\S\\n]*\\n){0,200}^[^\\S\\n]*-----END [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----" },
  { name: "OpenAI-style API key", pattern: "\\bsk-[A-Za-z0-9_-]{12,}\\b" },
  { name: "GitHub token", pattern: "(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})" },
  { name: "other service token", pattern: "\\b(?:glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{30,}|xox[abeoprs]-[A-Za-z0-9-]{10,}|AIza[A-Za-z0-9_-]{30,})" },
  { name: "AWS access key id", pattern: "\\b(?:AKIA|ASIA)[A-Z0-9]{16}\\b" },
  { name: "Bearer token", pattern: "\\bBearer\\s+[A-Za-z0-9._~+\\/-]+=*" },
  { name: "Basic or token authorization", pattern: "(?<pre>\\bauthorization\\\\?[\"']?\\s*[:=]\\s*\\\\?[\"']?(?:basic|token)\\s+)(?!\\[REDACTED\\])[^\\s\"'\\\\]+" },
  { name: "JWT", pattern: "\\beyJ[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\b" },
  { name: "password in a URL", pattern: "(?<pre>:\\/\\/[^\\s\\/:@\"']{0,200}:)(?!\\[REDACTED\\])[^\\s\\/@\"']{1,400}(?<post>@)" },
  { name: "environment secret assignment", pattern: "(?<pre>(?:^|\\n)[ \\t]*(?:export[ \\t]+)?[A-Za-z_][A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)[A-Za-z0-9_]*[ \\t]*=[ \\t]*)(?:\\\"[^\\\"\\n]*\\\"|'[^'\\n]*'|[^\\n#]*)" },
  // The same assignment behind something else on its line: a diff's `+`, `grep -n`, `declare -x`, a colour code.
  { name: "secret assignment inside a line", pattern: "(?<pre>\\b[A-Za-z0-9_]{0,64}(?:_KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?)=)(?!\\[REDACTED\\]|[($`{<?])(?:\\\\?\"[^\"\\n]+\"|'[^'\\n]+'|[^\\s\"'&]+)" },
  { name: "named token", pattern: "(?<pre>\\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|secret|password)\\b\\s*[:=]\\s*)(?!\\[REDACTED\\])[^\\s,;\\\"']+" },
  // JSON, YAML and code. The quotes stay, so the text around the value still reads as what it was.
  { name: "quoted named secret", pattern: "(?<pre>\\b[A-Za-z0-9_.-]{0,64}(?:api[_-]?key|private[_-]?key|(?:access|refresh|auth|github|gh|bot|id|session)[_-]?token|secret|password|passwd)\\\\?[\"']?\\s*[:=]\\s*(?<quote>\\\\?[\"']))(?!\\[REDACTED\\])(?:(?!\\k<quote>)[^\\n])+(?<post>\\k<quote>)" },
  // A bare `github_token: value`. Only a long value with a digit, because code says `next_token: string` all the time.
  { name: "bare compound token", pattern: "(?<pre>\\b[A-Za-z0-9.-]{0,64}_[A-Za-z0-9_.-]{0,64}(?<=[_-](?:key|token|secret|password))\\s*[:=]\\s*)(?!\\[REDACTED\\])(?=[^\\s,;\"']{0,200}\\d)[^\\s,;\"'()\\[\\]{}]{12,}" },
];
const SECRET_KEY = /(?:^|[_-])(api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|passwd|credential|private[_-]?key|client[_-]?secret|authorization)(?:$|[_-])/i;
export function redactText(value: string, rules: RedactionRule[] = DEFAULT_REDACTION_RULES): string {
  let result = redactSecrets(value);
  for (const rule of rules) {
    const regex = new RegExp(rule.pattern, "gim");
    result = result.replace(regex, (...args: unknown[]) => {
      const kept = args.at(-1);
      const { pre = "", post = "" } = (typeof kept === "object" ? kept : {}) as { pre?: string; post?: string };
      return `${pre}${REDACTED}${post}`;
    });
  }
  return result;
}
export function redactValue<T>(value: T, rules: RedactionRule[] = DEFAULT_REDACTION_RULES): T {
  if (typeof value === "string") return redactText(value, rules) as T;
  if (Array.isArray(value)) return value.map((item) => redactValue(item, rules)) as T;
  if (value && typeof value === "object") {
    const output: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) output[key] = SECRET_KEY.test(key) ? REDACTED : redactValue(item, rules);
    return output as T;
  }
  return value;
}
export function redactEvent(event: NormalizedEvent, rules: RedactionRule[] = DEFAULT_REDACTION_RULES): NormalizedEvent {
  return redactValue(event, rules);
}
