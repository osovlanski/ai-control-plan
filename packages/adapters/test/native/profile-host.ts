import { dirname } from "node:path";

// The test substitutes only the host login and model endpoint. exec leaves
// the native process holding the adapter's original stdin, stdout and PID.
export const bootstrap = `set -eu
umask 077
IFS= read -r config
printf '%s' "$config" | base64 -d > "$CODEX_HOME/config.toml"
# The folder with node and npm of this host stands in for /opt/aos-tools.
tools="$(dirname "$(command -v node)")"
sed "s|/opt/aos-tools/bin|$tools|" "$CODEX_HOME/config.toml" > "$CODEX_HOME/tools"
mv "$CODEX_HOME/tools" "$CODEX_HOME/config.toml"
if [ "$3" = drift ]; then
  sed 's/^developer_instructions=.*/developer_instructions="drift"/' "$CODEX_HOME/config.toml" > "$CODEX_HOME/drift"
  mv "$CODEX_HOME/drift" "$CODEX_HOME/config.toml"
fi
cat >> "$CODEX_HOME/config.toml" <<TOML
features.plugins=false
analytics.enabled=false
model_provider="fixture"
model_providers.fixture.name="fixture"
model_providers.fixture.base_url="$2"
model_providers.fixture.wire_api="responses"
model_providers.fixture.request_max_retries=0
model_providers.fixture.stream_max_retries=0
TOML
exec "$1" app-server --strict-config --listen stdio://`;

export const gate = { cmd: "echo approved >> marker", escalate: true };
// A pre-written solution fails the native preconditions. Check the bytes
// returned by the very commands that produced them, as well as the final tree.
export const edits = [
  { cmd: "cat sum.cjs" },
  { cmd: "grep -q 'a - b' sum.cjs && sed 's/a - b/a + b/' sum.cjs > corrected && mv corrected sum.cjs && cat sum.cjs" },
  { cmd: `test ! -e test.cjs && printf '%s\\n' "require('node:assert/strict').equal(require('./sum.cjs')(4, 3), 7);" > test.cjs && cat test.cjs` },
];

export function runtimeEnv(home: string, temp: string) {
  return {
    HOME: home, CODEX_HOME: home, TMPDIR: temp, PATH: dirname(process.execPath) + ":/usr/bin:/bin",
    LANG: "C.UTF-8", SHELL: "/bin/bash", GIT_CONFIG_NOSYSTEM: "1",
    HTTP_PROXY: "http://127.0.0.1:1", HTTPS_PROXY: "http://127.0.0.1:1", NO_PROXY: "127.0.0.1",
  };
}
