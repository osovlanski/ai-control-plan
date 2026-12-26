import { describe, expect, it } from "vitest";
import { redactEvent, redactText } from "../src/index.js";
import type { NormalizedEvent, RunId } from "../src/index.js";
describe("redaction", () => {
  it("removes realistic secrets from normalized payload and full raw provider data", () => {
    const secret = "sk-proj_abcdefghijklmnopqrstuvwxyz012345";
    const event: NormalizedEvent = { runId: "run_1" as RunId, ts: new Date().toISOString(), type: "tool.completed", summary: `Bearer abc.def.ghi ${secret}`, payload: { output: `API_TOKEN=${secret}\nSAFE=yes`, access_token: "opaque-token" }, raw: { request: { authorization: "Bearer abcdefghijklmnop", body: secret }, env: `PASSWORD=hunter2\nOPENAI_API_KEY=${secret}` } };
    const serialized = JSON.stringify(redactEvent(event));
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain("opaque-token");
    expect(serialized).not.toContain("hunter2");
    expect(serialized).not.toContain("abcdefghijklmnop");
    expect(serialized).toContain("[REDACTED]");
  });
  it("redacts env file contents in rendered text", () => {
    expect(redactText("DATABASE_PASSWORD=correct-horse\nNORMAL=value")).toBe("DATABASE_PASSWORD=[REDACTED]\nNORMAL=value");
  });

  // A made-up value in the shape real ones have: long, letters and digits.
  const V = "FAKEvalue0not0real0FAKEvalue0not0real0";
  const KEY = `-----BEGIN RSA PRIVATE KEY-----\n${V}\n${V}==\n-----END RSA PRIVATE KEY-----`;
  it.each([
    ["GitHub token", `cloned with ghp_${V}`, "cloned with [REDACTED]"],
    ["fine-grained GitHub token", `github_pat_${V}_${V}`, "[REDACTED]"],
    ["GitLab token", `glpat-${V}`, "[REDACTED]"],
    ["AWS key id", "id AKIAFAKENOTREAL12345 end", "id [REDACTED] end"],
    ["URL password", `git clone https://bot:${V}@example.invalid/x.git`, "git clone https://bot:[REDACTED]@example.invalid/x.git"],
    ["Basic header", `curl -H "Authorization: Basic ${V}==" x`, 'curl -H "Authorization: Basic [REDACTED]" x'],
    ["private key", `before\n${KEY}\nafter`, "before\n[REDACTED]\nafter"],
    ["JSON", `{"password": "${V} with spaces", "port": 5432}`, '{"password": "[REDACTED]", "port": 5432}'],
    ["camel case JSON", `{"accessToken":"${V}"}`, '{"accessToken":"[REDACTED]"}'],
    ["JSON inside JSON", String.raw`{"body":"{\"db_password\":\"${"FAKE-not-real"}\"}"}`, String.raw`{"body":"{\"db_password\":\"[REDACTED]\"}"}`],
    ["YAML", `github_token: ${V}\nname: x`, "github_token: [REDACTED]\nname: x"],
    [".npmrc", `//registry.example.invalid/:_authToken=${V}`, "//registry.example.invalid/:_authToken=[REDACTED]"],
    ["diff line", `+API_TOKEN=${V}`, "+API_TOKEN=[REDACTED]"],
    ["grep -n", `.env:3:API_TOKEN=${V}`, ".env:3:API_TOKEN=[REDACTED]"],
    ["declare -x", `declare -x API_TOKEN="${V}"`, "declare -x API_TOKEN=[REDACTED]"],
    ["command prefix", `CI=1 API_TOKEN=${V} npm test`, "CI=1 API_TOKEN=[REDACTED] npm test"],
  ])("hides a secret: %s", (_name, text, expected) => {
    expect(redactText(text)).toBe(expected);
    expect(redactText(expected)).toBe(expected);
  });

  it("hides a private key block that was cut, at either end", () => {
    const lines = KEY.split("\n");
    expect(redactText(["log", ...lines.slice(0, 2)].join("\n"))).toBe("log\n[REDACTED]");
    expect(redactText([...lines.slice(2), "log"].join("\n"))).toBe("[REDACTED]\nlog");
  });

  it("hides object values by their key", () => {
    expect(redactEvent({ payload: { authorization: "Basic x", private_key: "x", tokens: 5 } } as unknown as NormalizedEvent))
      .toEqual({ payload: { authorization: "[REDACTED]", private_key: "[REDACTED]", tokens: 5 } });
  });

  // A goal is redacted before the agent reads it, so ordinary text has to come through unchanged.
  it.each([
    "Basic validation of the token flow; then rotate the secret by hand",
    "const next_token = parser.nextToken();",
    "input_tokens: 1200, output_tokens: 34, max_tokens: 4096",
    "type Page = { next_token: string; sort_key: number }",
    "see https://example.invalid:8443/a@b and http://127.0.0.1:4317/api/tasks",
    "git@github.com:org/repo.git",
    "TOKEN=$(cat file) and token=${API_TOKEN}",
    "-----BEGIN PUBLIC KEY-----\nabc\n-----END PUBLIC KEY-----",
    "commit d230b1701f0c8e7a6b5c4d3e2f1a0b9c8d7e6f5a",
    "set monkey=banana hotkey: ctrl+k",
  ])("leaves ordinary text alone: %s", (text) => expect(redactText(text)).toBe(text));

  it("stays fast on long output", () => {
    const started = performance.now();
    for (const text of ["a".repeat(200_000), "a.b_c-".repeat(30_000), "://a:".repeat(40_000), "x_key: ".repeat(30_000), "-----BEGIN PRIVATE KEY-----\n".repeat(3_000)]) redactText(text);
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});
