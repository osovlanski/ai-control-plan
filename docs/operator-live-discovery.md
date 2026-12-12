# Read-only local model discovery

Phase 2B adds a manual local inventory reader for [Operator V2](intelligent-operator-v2.md). It consumes an existing Codex cache or an operator-maintained list of configured Claude aliases. It never starts a client, refreshes login, probes a model, updates routing or writes a snapshot.

## Scope

Use one trusted directory per account and execution lane. Supply an operator-inventory.json with this shape, replacing the synthetic labels and runtime revision. Use opaque local names. Keep credentials, raw user IDs, emails and token-derived hashes out of these fields.

```json
{
  "scope": {
    "version": 1, "workspace": "example", "provider": "openai",
    "assistantId": "example-codex", "accountGroup": "group-a",
    "accountKind": "subscription", "runAs": "plane",
    "loginRevision": "login-1", "runtimeRevision": "0.177.3"
  },
  "previous": []
}
```

For Claude use provider anthropic and its own assistant, group and revision. Add top-level selectors (for example ["opus", "sonnet"]) and observedAt (the UTC timestamp of the manifest observation). Supply no Codex directory. Explicit scope is an operator assertion. The reader cannot identify who populated a cache. Start a fresh inventory after login, lane or runtime changes.

From the repository root, use absolute directory paths.

```bash
pnpm --silent --filter @agent-plane/api exec node --import tsx src/bin/operator-live-discovery.ts "$INVENTORY_DIR" "$CODEX_HOME"
pnpm --silent --filter @agent-plane/api exec node --import tsx src/bin/operator-live-discovery.ts "$CLAUDE_INVENTORY_DIR"
```

Only models_cache.json is read in the supplied Codex directory. Inputs must be regular, single-link files. The scope file is limited to 256 KiB, the cache to 16 MiB. Use the runtime's own directory on the intended lane. Both forms require UTC evidence less than 24 hours old. Hidden Codex rows are skipped. Unknown visibility, unfamiliar selector formats, empty or conflicting listings and invalid timestamps stop the scan. Update the format allowlist with fixtures if a provider changes naming conventions.

## Output

Standard output contains a #443 compatible batch and its dry-run report. To compare later, supply the target objects of added and unchanged rows as previous in the same scope. The CLI preserves recognized advertised effort names only. Access and launch remain unknown. A successful manual CLI call alone still cannot prove Plane launch support. Supply trusted evidence independently at evaluation time. Never enable a model or spend quota based solely on this output.
