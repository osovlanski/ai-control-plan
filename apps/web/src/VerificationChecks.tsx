import type { TaskVerificationSummary, VerificationView } from "./api.js";
import { verificationCheckView, verificationSummaryLabel, verificationVerdict } from "./orbital.js";

/** Aggregate verdict: the plane's `passed`, read with blocked/skipped counts. */
export function VerificationVerdict({ verification, testId = "verification-verdict" }: { verification: VerificationView; testId?: string }) {
  const v = verificationVerdict(verification);
  const extra = [v.blocked && v.label !== "blocked" ? `${v.blocked} blocked` : "", v.skipped ? `${v.skipped} skipped` : ""]
    .filter(Boolean)
    .join(", ");
  return (
    <>
      <strong data-testid={testId}>{v.label}</strong>
      {extra && ` (${extra})`}
    </>
  );
}

/** Per-check rows. A check with no `status` keeps the passed/failed reading. */
export function VerificationChecks({ verification }: { verification: VerificationView }) {
  if (verification.checks.length === 0) return null;
  return (
    <ul className="verification-checks" aria-label="Verification checks">
      {verification.checks.map((check, i) => {
        const view = verificationCheckView(check);
        return (
          <li key={check.checkId ?? `${check.name}-${i}`} data-status={view.label}>
            <strong className={view.tone}>{view.label}</strong> <span className="mono">{check.name}</span>
            {!view.required && <span className="fine-print"> · not required</span>}
            {view.detail && <div className="verification-check-detail">{view.detail}</div>}
          </li>
        );
      })}
    </ul>
  );
}

const CHIP_TONES: Record<string, string> = {
  passed: "tone-complete",
  failed: "tone-failed",
  blocked: "tone-human",
  interrupted: "tone-failed",
};

/**
 * Header chip: the same verdict the Runs & results tab shows, or the plane's summary word when
 * no event carries the checks, or "not run" when the task has no verification record.
 */
export function VerificationChip({ verification, summary, onOpen }: {
  verification: VerificationView | null;
  summary: TaskVerificationSummary | null | undefined;
  onOpen: () => void;
}) {
  const label = verification ? verificationVerdict(verification).label : summary ? verificationSummaryLabel(summary) : "not run";
  return (
    <button
      type="button"
      className={`badge verification-chip ${CHIP_TONES[label] ?? "tone-neutral"}`}
      data-verification={label}
      aria-label={`Verification ${label}. Open Runs & results`}
      title="Open Runs & results"
      onClick={onOpen}
    >
      Verification{" "}
      {verification ? <VerificationVerdict verification={verification} testId="verification-chip-verdict" /> : <strong data-testid="verification-chip-verdict">{label}</strong>}
    </button>
  );
}
