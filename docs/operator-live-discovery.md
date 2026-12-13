# Read-only local model discovery

Phases 2B and 2D provide a manual local inventory reader for [Operator V2](intelligent-operator-v2.md). It consumes an existing Codex cache or an operator-maintained list of configured Claude aliases. It never starts a client, refreshes login, probes a model, updates routing or writes a snapshot.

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

Only models_cache.json is read in the supplied Codex directory. Inputs must be regular, single-link files. The scope file is limited to 256 KiB, the cache to 16 MiB. Use the runtime's own directory on the intended lane. Both forms require UTC evidence less than 24 hours old. Hidden Codex rows are skipped. If present, `client_version` must exactly match `scope.runtimeRevision`. A missing version leaves the runtime as an operator assertion.

Claude manifests accept `fable`, `opus`, `sonnet`, `haiku`, `opusplan`, `default` and full Claude IDs. The reader accepts a single literal `[1m]` suffix on Opus, Sonnet, Fable and full IDs in the Anthropic scope. Each spelling identifies a separate requested target. For example, a successful run on `fable` cannot establish access to `fable[1m]` or `claude-fable-5-2`. Only list selectors observed in this scope. Recognition alone says nothing about availability or context support.

## Output

- Exit 0 marks a complete scan. Output includes `complete: true`, a #443 compatible batch and its dry-run report. Only these scans may replace the baseline. For the next comparison, supply the added and unchanged target objects as `previous` in the same scope.
- Exit 2 marks a partial scan. An unfamiliar selector or visibility string leaves recognized rows visible in the report alongside sanitized counts under `skipped`. The CLI emits `complete: false`, `batch: null` and an empty removal list. Keep the previous baseline and update the format allowlist with fixtures before another scan.
- Exit 1 means invalid input. Empty or entirely unrecognized inventories, malformed rows, conflicting duplicates, version mismatches and invalid timestamps fail without JSON output.

The CLI preserves recognized advertised effort names only. `advertisedDefaults` lists Codex defaults only when the model also advertises the corresponding level. These hints stay outside the evidence batch. Access and launch remain unknown. A successful manual CLI call alone still cannot prove Plane launch support. Supply trusted evidence independently at evaluation time. Never enable a model or spend quota based solely on this output.

## Optional Plane SDK home for OpenAI

The default still uses the existing runtime environment. To plan an isolated installation, use a dedicated owner-created directory outside the interactive home and all repositories. This example shows only the assistant option. Preserve the existing assistant and policy settings.

```yaml
assistants:
  personal-codex:
    provider: openai
    options:
      isolatedCodexHome: /absolute/private/path/plane-codex
```

1. Prepare the directory as the Plane OS user with mode 0700 and a canonical absolute path. Never use the interactive ~/.codex, a symlink or a shared daemon directory. Do not copy auth.json. Use a separate owner login into this home, with file-backed credentials. Stop if the installed runtime cannot support that login. Keep auth.json a private, single-link regular file.
2. Activate the option only during an approved configuration change. The Plane execution adapter and version probe use the SDK binary. The subprocess receives HOME and CODEX_HOME pointing at the isolated directory plus PATH, LANG, LC_ALL and TZ when present. The SDK supplies its own launch metadata. The adapter requests forced_login_method=chatgpt and cli_auth_credentials_store=file. No inherited API key or base URL is forwarded. The isolated mode excludes app-server input, agent launches, SDK credential overrides and profile MCP secret injection. The separate scratch prompt-input probe remains credential-free.
3. Check the SDK version and login status before discovery. The auth indicator checks file presence and permissions only. It cannot verify the account, subscription, model, effective effort, credit spending or quota limits. Directory separation does not create an OS sandbox. Use an owner-controlled configuration and review any project settings. Do not assume the interactive model pin, hooks or prior threads are present.
4. Point the inventory reader at that same home. Use the numeric SDK binary version as runtimeRevision and a fresh opaque loginRevision. A missing, stale or mismatched cache blocks discovery. Never substitute the desktop daemon's cache. This change neither populates the cache nor authorizes an inference request.
5. To roll back, remove the option during a maintenance window, reload using the deployment runbook and invalidate the isolated scope's observations. Leave credential cleanup to the owner.
