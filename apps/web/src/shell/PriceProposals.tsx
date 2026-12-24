import { useState } from "react";
import { api, type ModelPriceProposal } from "../api.js";
import { Button, Card } from "../ui.jsx";

const usd = (value: number | undefined) => value === undefined ? "unknown" : `$${value}`;
const change = (from: number | undefined, to: number | undefined, hasCurrent: boolean) =>
  !hasCurrent || from === to ? usd(to) : `${usd(from)} → ${usd(to)}`;

/** Every number an approval enters, with the one it replaces where they differ. */
export function proposalText({ reason, price, current }: ModelPriceProposal): string {
  const numbers = [
    `input ${change(current?.inputPerMtok, price.inputPerMtok, !!current)}`,
    `output ${change(current?.outputPerMtok, price.outputPerMtok, !!current)}`,
    `cache read ${change(current?.cacheReadPerMtok, price.cacheReadPerMtok, !!current)}`,
    `cache write ${change(current?.cacheWritePerMtok, price.cacheWritePerMtok, !!current)}`,
  ].join(" · ");
  return `${{ new: "New price", changed: "Changed", expiring: "Same price, needs renewing" }[reason]}: ${numbers}`;
}

/**
 * Prices read from a provider's page, waiting for a person. Shown only when there is something to approve. A price is
 * approved by the digest of the numbers on screen, so a list that changed meanwhile is refused and shown again.
 */
export function PriceProposals({ proposals, onChange }: { proposals: ModelPriceProposal[]; onChange(next: ModelPriceProposal[]): void }) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  if (!proposals.length) return note ? <p role="status" className="fine-print">{note}</p> : null;

  const approve = async (chosen: ModelPriceProposal[]) => {
    setBusy(true);
    try {
      const { approved, priceProposals } = await api.approvePrices(chosen.map((proposal) => proposal.digest));
      setNote(`${approved.length === 1 ? `${approved[0]!.modelId}: price` : `${approved.length} prices`} saved.`);
      onChange(priceProposals);
    } catch (err) {
      setNote(err instanceof Error ? err.message : String(err));
      await api.models().then((r) => onChange(r.priceProposals ?? []), () => undefined);
    } finally { setBusy(false); }
  };

  const sources = [...new Map(proposals.map((proposal) => [proposal.sourceUrl, proposal.readAt]))];
  return (
    <Card>
      <section className="price-proposals" aria-labelledby="price-proposals-title">
        <h3 id="price-proposals-title">{proposals.length === 1 ? "1 model price to approve" : `${proposals.length} model prices to approve`}</h3>
        <p className="fine-print">
          US dollars per million tokens. Nothing uses these until you approve them. Read from{" "}
          {sources.map(([url, readAt], i) => (
            <span key={url}>{i > 0 && ", "}<a href={url} target="_blank" rel="noreferrer">the official price page</a> on {new Date(readAt).toLocaleString()}</span>
          ))}.
        </p>
        <ul>
          {proposals.map((proposal) => (
            <li key={proposal.digest}>
              <div>
                <strong>{proposal.modelId}</strong>
                <div>{proposalText(proposal)}</div>
                {proposal.note && <div className="fine-print">Saved as {proposal.note}.</div>}
              </div>
              <Button variant="secondary" disabled={busy} aria-label={`Approve the price of ${proposal.modelId}`} onClick={() => void approve([proposal])}>Approve</Button>
            </li>
          ))}
        </ul>
        {proposals.length > 1 && <Button disabled={busy} onClick={() => void approve(proposals)}>Approve all {proposals.length}</Button>}
        {note && <p role="status" className="fine-print">{note}</p>}
      </section>
    </Card>
  );
}
