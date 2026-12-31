import failed from "../assets/orbit/bead-failed.webp";
import needs from "../assets/orbit/bead-needs.webp";
import waiting from "../assets/orbit/bead-waiting.webp";
import layer from "../assets/apps/layer.webp";
import type { VersionChange, VersionTone } from "@agent-plane/core";
import { useInstalledVersion, versionView, type VersionView } from "./installed-version.js";

const BEAD: Partial<Record<VersionTone, string>> = { coming: waiting, "needs-you": needs, failed };
const SHOWN = 3;

const Change = ({ change }: { change: VersionChange }) => <p className="version-change">{change.pullRequest && <span>#{change.pullRequest}</span>} <bdi>{change.title}</bdi></p>;

/** The versions as glass layers: the one that runs lies on the ones before it, and a newer one floats above until it is installed. */
function Layers({ next }: { next: VersionTone | null }) {
  const bead = next && BEAD[next];
  return <div className={`version-layers${next ? ` is-${next}` : ""}`} aria-hidden="true">
    {[0, 1, 2].map(i => <img key={i} src={layer} alt="" draggable={false} />)}
    {next && <img className="is-next" src={layer} alt="" draggable={false} />}
    {bead && <img className="is-bead" src={bead} alt="" draggable={false} />}
  </div>;
}

export function VersionPanel({ view }: { view: VersionView }) {
  const { update, changes, more } = view;
  const rest = changes.length - SHOWN + more;
  return <section className="settings-card settings-version" aria-labelledby="settings-version">
    <Layers next={update && changes.length ? update.tone : null} />
    <div className="version-now">
      <h2 id="settings-version">Version</h2>
      <p className="version-number">{view.name}</p>
      {view.installed && <p className="version-at">{view.installed}</p>}
      {(view.failed ?? view.checked) && <p className="settings-fine">{view.failed ?? view.checked}</p>}
    </div>
    <div className="version-facts">
      {update && <div>
        <h3><span className={`status-dot status-${view.dot}`} aria-hidden="true" />{update.title}</h3>
        {changes.slice(0, SHOWN).map((c, i) => <Change key={i} change={c} />)}
        {rest > 0 && <p className="settings-fine">and {rest} more</p>}
        <p className="settings-fine">{update.text}</p>
      </div>}
      {view.newest && <div><h3>Newest in {view.name}{view.commit && <code>{view.commit}</code>}</h3><Change change={view.newest} /></div>}
    </div>
  </section>;
}

/** Nothing until the plane answered, and nothing from one that cannot say: a version is never guessed. */
export function VersionCard() {
  const view = versionView(useInstalledVersion(true), Date.now());
  return view && <VersionPanel view={view} />;
}
