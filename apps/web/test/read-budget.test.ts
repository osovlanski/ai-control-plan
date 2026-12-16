import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, api, isRateLimited } from "../src/api.js";
import { readGateRemaining, resetReadBudget, retryAfterSeconds } from "../src/read-budget.js";
import { startPolling } from "../src/board/poll.js";

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); resetReadBudget(); });

const json = (body: unknown, init: ResponseInit = {}) => new Response(JSON.stringify(body), init);

describe("read budget", () => {
  it("parses Retry-After as seconds or an HTTP date, clamped to 1..60", () => {
    const now = Date.parse("2026-12-16T09:00:00.000Z");
    expect(retryAfterSeconds("17", now)).toBe(17);
    expect(retryAfterSeconds("0", now)).toBe(1);
    expect(retryAfterSeconds("900", now)).toBe(60);
    expect(retryAfterSeconds("Wed, 16 Dec 2026 09:00:30 GMT", now)).toBe(30);
    expect(retryAfterSeconds(null, now)).toBeNull();
    expect(retryAfterSeconds("soon", now)).toBeNull();
  });

  it("sends one request for concurrent reads of the same URL, and gives each caller its own copy", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => json([{ id: "AG-1", goal: "g", state: "RUNNING" }]));
    vi.stubGlobal("fetch", fetchMock);
    const [a, b] = await Promise.all([api.tasks(), api.tasks()]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(a).toEqual(b);
    expect(a).not.toBe(b);
    a[0]!.goal = "changed by one view";
    expect(b[0]!.goal).toBe("g");
    await api.tasks(); // settled: the next read goes out again
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("never shares or gates writes", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => json({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    await Promise.all([api.cancel("AG-1"), api.cancel("AG-1")]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("after a 429 on a read, fails reads fast until Retry-After passes, and leaves writes alone", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-16T09:00:00.000Z") });
    const fetchMock = vi.fn().mockResolvedValueOnce(json({ error: "rate limited" }, { status: 429, headers: { "retry-after": "20" } }))
      .mockImplementation(async () => json([]));
    vi.stubGlobal("fetch", fetchMock);
    const first = await api.tasks().catch((e: unknown) => e);
    expect(first).toBeInstanceOf(ApiError);
    expect(first).toMatchObject({ status: 429, retryAfter: 20 });
    expect(readGateRemaining()).toBe(20_000);

    const gated = await api.assistants().catch((e: unknown) => e);
    expect(isRateLimited(gated)).toBe(true);
    expect(gated).toMatchObject({ reason: "client_backoff" });
    expect(fetchMock).toHaveBeenCalledTimes(1); // the gated read never reached the plane

    await api.cancel("AG-1"); // a command still goes out
    expect(fetchMock).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(20_000);
    await expect(api.tasks()).resolves.toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("a poller waits out the gate instead of reading on its normal cadence", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-16T09:00:00.000Z") });
    const fetchMock = vi.fn().mockResolvedValueOnce(json({ error: "rate limited" }, { status: 429, headers: { "retry-after": "30" } }))
      .mockImplementation(async () => json([]));
    vi.stubGlobal("fetch", fetchMock);
    const load = vi.fn(async () => { await api.tasks().catch(() => undefined); });
    const poller = startPolling(load, 4000);
    await vi.advanceTimersByTimeAsync(0);
    expect(load).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(25_000); // several 4 s periods inside the 30 s wait
    expect(load).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(7_000);
    expect(load).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    poller.stop();
  });
});
