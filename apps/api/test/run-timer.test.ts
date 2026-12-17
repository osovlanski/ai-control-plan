/** A4: the legacy path's run limit pauses while the run awaits an approval answer. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PausableRunTimer } from "../src/modules/run-timer.js";

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(0); });
afterEach(() => { vi.useRealTimers(); });

describe("PausableRunTimer", () => {
  it("a run waiting twice its limit on approval survives, then hits its limit on running time only", () => {
    const limit = vi.fn(), expired = vi.fn();
    const t = new PausableRunTimer({ limitMs: 1_000, approvalWaitMs: 10_000, onLimit: limit, onApprovalExpired: expired });
    vi.advanceTimersByTime(400);
    t.pause();
    vi.advanceTimersByTime(2_000);
    expect(limit).not.toHaveBeenCalled();
    t.resume();
    vi.advanceTimersByTime(599);
    expect(limit).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(limit).toHaveBeenCalledOnce();
    expect(expired).not.toHaveBeenCalled();
  });

  it("a forgotten approval fires the approval-expired callback, never the limit", () => {
    const limit = vi.fn(), expired = vi.fn();
    const t = new PausableRunTimer({ limitMs: 1_000, approvalWaitMs: 500, onLimit: limit, onApprovalExpired: expired });
    t.pause();
    vi.advanceTimersByTime(500);
    expect(expired).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(5_000);
    expect(limit).not.toHaveBeenCalled();
    t.resume(); // too late: nothing re-arms
    vi.advanceTimersByTime(5_000);
    expect(limit).not.toHaveBeenCalled();
  });

  it("the allowance is per run, summed over waits; with none left a wait counts", () => {
    const limit = vi.fn(), expired = vi.fn();
    const t = new PausableRunTimer({ limitMs: 1_000, approvalWaitMs: 300, onLimit: limit, onApprovalExpired: expired });
    t.pause(); vi.advanceTimersByTime(200); t.resume();
    t.pause(); vi.advanceTimersByTime(99); t.resume();
    t.pause(); vi.advanceTimersByTime(1);
    expect(expired).toHaveBeenCalledOnce();
  });

  it("without an allowance it is the old timer", () => {
    const limit = vi.fn();
    const t = new PausableRunTimer({ limitMs: 1_000, onLimit: limit });
    t.pause();
    vi.advanceTimersByTime(1_000);
    expect(limit).toHaveBeenCalledOnce();
  });

  it("clear stops both timers", () => {
    const limit = vi.fn();
    const t = new PausableRunTimer({ limitMs: 10, approvalWaitMs: 10, onLimit: limit });
    t.pause(); t.clear();
    vi.advanceTimersByTime(1_000);
    expect(limit).not.toHaveBeenCalled();
  });
});
