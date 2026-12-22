import { expect, it, vi } from "vitest";
import { FAKE_KEY, jevBody, runCli, type Deps } from "../src/modules/k20-judge-replay.js";

const account = "a".repeat(32);
const args = ["--out", "report", "--corpus", "synthetic", "--max-requests", "1"];
const live = ["--live", "--input-workspace", "personal"];
const google = ["--judge", "google-decision", "--model", "gemini-decision-2"];
const clef = ["--judge", "cloudflare-clef"];

function fixture() {
  const body = jevBody("review", 0.8, 0.3, "jev-1.14") as {
    answers: Record<string, Record<string, unknown>>; model: string;
  };
  return body;
}

function harness(payload: unknown, name = "personal", status = 200) {
  const fetch = vi.fn(async (_url: unknown, _init?: RequestInit) => Response.json(payload, { status }));
  const writeFile = vi.fn((_path: string, _text: string) => {});
  const workspace = vi.fn(() => ({ name, decisions: {
    discoveryProvider: "typesafe" as const, typesafeApiKeyRef: "JEV_KEY", typesafeRoute: "direct" as const,
  } }));
  const deps: Deps = {
    fetch, writeFile, workspace, now: () => 0,
    env: { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: FAKE_KEY, GEMINI_API_KEY: FAKE_KEY, JEV_KEY: FAKE_KEY },
    readFile: path => {
      expect(path).toBe("synthetic");
      return JSON.stringify({ id: "one", goal: "Check this example", source: "synthetic" });
    },
  };
  return { fetch, writeFile, workspace, deps, run: (...flags: string[]) => runCli([...args, ...flags], deps, "unused") };
}

it("uses the account-scoped Clef endpoint, unwraps result and records actual model and usage", async () => {
  const result = { ...fixture(), model: "@cf/cloudflare/clef-flash-42", usage: { input_tokens: 18, output_tokens: 0 } };
  const h = harness({ success: true, result });
  expect((await h.run(...clef, ...live, "--model", "clef-flash-1")).stdout).toContain("answered=1");
  expect(h.fetch).toHaveBeenCalledTimes(1);
  const [url, init] = h.fetch.mock.calls[0]!;
  expect(url).toBe(`https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/@cf/cloudflare/clef-flash-1`);
  expect(init?.redirect).toBe("error");
  expect(init?.headers).toMatchObject({ authorization: `Bearer ${FAKE_KEY}` });
  expect(JSON.parse(String(init?.body))).toMatchObject({ model: "clef-flash", state: { goal: "Check this example" } });
  const report = h.writeFile.mock.calls[0]![1];
  expect(report).toContain(result.model);
  expect(report).toContain("input_tokens=18, output_tokens=0");
  expect(report).not.toContain(FAKE_KEY);
});

function decision() {
  const { answers } = fixture();
  answers.kind!.confidence = 0.7;
  answers.needs_repo!.confidence = 0.8;
  answers.high_stakes!.confidence = 0.7;
  return { answers, usage: { total_input_tokens: 14, total_tokens: 16 } };
}

it("sends Google input and all three questions once, without claiming a model echo", async () => {
  const h = harness(decision());
  expect((await h.run(...google, ...live)).stdout).toContain("answered=1");
  expect(h.fetch).toHaveBeenCalledTimes(1);
  const [url, init] = h.fetch.mock.calls[0]!;
  expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/decisions");
  expect(init?.headers).toMatchObject({ "x-goog-api-key": FAKE_KEY });
  expect(init?.headers).not.toHaveProperty("authorization");
  const body = JSON.parse(String(init?.body));
  expect(body).toMatchObject({ input: "Check this example", model: "gemini-decision-2" });
  expect(Object.keys(body.questions)).toEqual(["kind", "needs_repo", "high_stakes"]);
  expect(body).not.toHaveProperty("state");
  const report = h.writeFile.mock.calls[0]![1];
  expect(report).toContain("unreported");
  expect(report).toContain("total_tokens=16");
  expect(report).not.toContain(FAKE_KEY);
});

it("keeps the TypeSafe route with an explicit pin", async () => {
  const h = harness(fixture());
  await h.run("--judge", "typesafe", "--model", "jev-1.14", ...live);
  expect(JSON.parse(String(h.fetch.mock.calls[0]![1]?.body)).model).toBe("jev-1.14");
});

it("refuses incomplete responses, invalid probabilities and failures without retries", async () => {
  for (const field of ["confidence", "probabilities"]) {
    const p = decision();
    delete p.answers.kind![field];
    expect((await harness(p).run(...google, ...live)).stdout).toContain("invalid=1");
  }
  const p = decision();
  delete p.answers.needs_repo!.confidence;
  expect((await harness(p).run(...google, ...live)).stdout).toContain("invalid=1");
  const result = { ...fixture(), usage: { input_tokens: 1, output_tokens: 0 } };
  result.answers.kind!.probabilities = { general: 0, coding: 0, research: 0, review: 0.7 };
  for (const payload of [result, { success: true, result }, { success: false, result: fixture() }]) {
    expect((await harness(payload).run(...clef, ...live)).stdout).toContain("invalid=1");
  }
  const h = harness({}, "personal", 429);
  expect((await h.run(...google, ...live)).stdout).toContain("error=1");
  expect(h.fetch).toHaveBeenCalledTimes(1);
});

it("blocks missing pins, credentials, flags and non-personal workspaces before sending", async () => {
  const h = harness({}, "work");
  expect((await h.run("--judge", "google-decision", ...live)).code).toBe(2);
  expect((await h.run(...clef, "--model", "../other", ...live)).code).toBe(2);
  for (const flags of [clef, google]) {
    expect((await h.run(...flags)).code).toBe(3);
    expect((await h.run(...flags, "--live")).code).toBe(3);
    expect((await h.run(...flags, ...live)).code).toBe(3);
    const missing = harness({});
    missing.deps.env = { CLOUDFLARE_ACCOUNT_ID: account };
    expect((await missing.run(...flags, ...live)).code).toBe(3);
    expect(missing.fetch).not.toHaveBeenCalled();
  }
  expect(h.fetch).not.toHaveBeenCalled();
  expect(h.writeFile).not.toHaveBeenCalled();
});

it("accepts independently rounded probabilities and names why an answer is refused", async () => {
  const p = decision();
  p.answers.kind!.probabilities = { review: 0.9373, coding: 0.0211, research: 0.0209, general: 0.0206 };
  p.answers.kind!.confidence = 0.9373;
  expect((await harness(p).run(...google, ...live)).stdout).toContain("answered=1");
  delete p.answers.needs_repo!.confidence;
  const h = harness(p);
  await h.run(...google, ...live);
  expect(h.writeFile.mock.calls[0]![1]).toContain("invalid noul confidence");
});

it("stops after the first refusal that every later goal would repeat", async () => {
  for (const status of [400, 403, 404]) {
    const h = harness({}, "personal", status);
    h.deps.readFile = () => [1, 2, 3].map(i => JSON.stringify({ id: `g${i}`, goal: `synthetic ${i}`, source: "synthetic" })).join("\n");
    await h.run("--max-requests", "3", ...google, ...live);
    expect(h.fetch).toHaveBeenCalledTimes(1);
  }
});
