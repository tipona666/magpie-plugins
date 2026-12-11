# Upstream Tracking (`zen-free`)

This package is a downstream fork of the official community `zen-free` plugin with multi-account and Magpie IP proxy binding support.

## Upstream Source

- **Repository**: https://github.com/magpie-community/plugins
- **Directory**: `packages/zen-free`
- **Direct URL**: https://github.com/magpie-community/plugins/tree/main/packages/zen-free
- **Package**: `@magpie-community/opencode-zen-free-auth`
- **Base Version**: `0.1.35`
- **Base Commit**: `b2116249fa2b843a919626d4f7477f96e194b24f` (`2026-12-09`, `zen-free: every tool not OpenCode's own goes under a hashed name (#2233)`)
- **Last Synced**: `2026-12-11`

## Downstream Changes (Keep When Syncing Upstream)

| File | Status | Purpose |
| --- | --- | --- |
| `magpie-proxies.mjs` | Added | Reads Magpie `settings.json` saved proxies, binds per-account `accountProxies` in `providers.json`, manages multi-account naming/deduplication (`sameZenFreeAccount`), and runs batch proxy-to-account sync (`syncProxyAccounts`). |
| `provider.mjs` | Modified | Removed `auth.single: true`; added two keyless sign-in methods (manual proxy pick + batch generation from Magpie proxy list); added `auth.same`, live proxy label + `sync-proxies` card action in `auth.usage` / `auth.action`; scoped generated `sessionID` per account (`authAccountScope`) to isolate sessions across IPs on failover. |
| `package.json` | Modified | Changed package name to `@tipona666/opencode-zen-free-auth`, added `magpie-proxies.mjs` and `UPSTREAM.md` to `files`, and recorded `upstream` metadata. |
| `keyless.test.mjs` | Modified | Updated assertions for multi-account keyless metadata (no `single: true`, two keyless methods). |
| `multi-account.test.mjs` | Added | Unit and integration tests for multi-account creation, manual/batch Magpie proxy binding, card action sync, security (no credential leakage), and per-account session isolation. |
| `README.md` | Modified | Documented multi-account & Magpie proxy binding workflows and upstream provenance. |
| `models.mjs`, `stream.mjs`, `tool-response.mjs`, `opencode.mjs`, `opencode2.mjs`, `index.mjs` | Unchanged | Identical to upstream `b2116249fa2b843a919626d4f7477f96e194b24f` for minimal merge friction. |

## How to Check & Merge Upstream Updates

1. Inspect commits in upstream `packages/zen-free` since the base commit:
   ```sh
   gh api 'repos/magpie-community/plugins/commits?path=packages/zen-free&since=2026-12-09T08:12:23Z' \
     --jq '.[] | "\(.sha[0:10]) \(.commit.committer.date) \(.commit.message | split("\n")[0])"'
   ```
2. View upstream diff from `b2116249fa2b843a919626d4f7477f96e194b24f` to latest `main`:
   ```sh
   gh api repos/magpie-community/plugins/compare/b2116249fa2b843a919626d4f7477f96e194b24f...main \
     --jq '.files[] | select(.filename | startswith("packages/zen-free/")) | {filename, status, patch}'
   ```
3. Re-apply upstream updates to unchanged files directly (`models.mjs`, `stream.mjs`, `tool-response.mjs`, `opencode2.mjs`) and merge `provider.mjs` changes cleanly around the `auth` and `sessionID` hooks.
4. Update `package.json`'s `upstream.commit` / `upstream.version` and this `UPSTREAM.md`, then run `bun test`.
