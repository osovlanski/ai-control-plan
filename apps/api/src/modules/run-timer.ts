/**
 * A4 (owner decision 2026-12-12, docs/project-memory-log.md "Approval waits will pause the run
 * clock"): the legacy path's per-run timer. It counts running time only: while the run awaits an
 * approval answer it stops, and a second timer bounds the wait itself. When that allowance is used
 * up the approval-expired callback runs, which cancels the run (it never approves anything).
 *
 * The allowance is per run, summed over every wait. With no allowance (or none left) a wait is not
 * paused and counts against the limit, as before A4.
 */
export interface RunTimerOptions {
  limitMs: number;
  approvalWaitMs?: number;
  onLimit: () => void;
  /** Defaults to `onLimit`. */
  onApprovalExpired?: () => void;
  /** Must tick with the timers (`Date.now` by default; fake timers move both). */
  now?: () => number;
  /** A drain that never ends must not hold the process up. */
  unref?: boolean;
}

export class PausableRunTimer {
  private handle: ReturnType<typeof setTimeout> | undefined;
  private leftMs: number;
  private armedAtMs = 0;
  private allowanceLeftMs: number;
  private waitStartedAtMs: number | undefined;
  private done = false;

  constructor(private readonly o: RunTimerOptions) {
    this.leftMs = Math.max(0, o.limitMs);
    this.allowanceLeftMs = Math.max(0, o.approvalWaitMs ?? 0);
    this.arm(this.leftMs, () => this.fire(o.onLimit));
  }

  /** True while an approval wait is paused. */
  get waiting(): boolean {
    return this.waitStartedAtMs !== undefined;
  }

  /** The run asked for an approval. */
  pause(): void {
    if (this.done || this.waiting || this.allowanceLeftMs <= 0) return;
    const now = this.now();
    this.leftMs = Math.max(0, this.leftMs - (now - this.armedAtMs));
    clearTimeout(this.handle);
    this.waitStartedAtMs = now;
    this.arm(this.allowanceLeftMs, () => this.fire(this.o.onApprovalExpired ?? this.o.onLimit));
  }

  /** The approval was answered, or the run moved on. */
  resume(): void {
    if (this.done || this.waitStartedAtMs === undefined) return;
    const now = this.now();
    this.allowanceLeftMs = Math.max(0, this.allowanceLeftMs - (now - this.waitStartedAtMs));
    this.waitStartedAtMs = undefined;
    clearTimeout(this.handle);
    this.arm(this.leftMs, () => this.fire(this.o.onLimit));
  }

  clear(): void {
    this.done = true;
    clearTimeout(this.handle);
  }

  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  private arm(ms: number, fire: () => void): void {
    this.armedAtMs = this.now();
    this.handle = setTimeout(fire, ms);
    if (this.o.unref) this.handle.unref?.();
  }

  private fire(callback: () => void): void {
    if (this.done) return;
    this.done = true;
    callback();
  }
}
