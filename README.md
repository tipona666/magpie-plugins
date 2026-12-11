# tipona666 Magpie Plugins

Self-maintained [Magpie](https://usemagpie.ai) & [OpenCode](https://opencode.ai) plugins owned by `tipona666`.

Forked/customized plugins in this repository explicitly track their upstream repository, directory, version, and base commit in both `package.json` (`"upstream"`) and `UPSTREAM.md` so upstream changes can be audited and merged cleanly.

## Plugins

| Package | Provider ID | Enhancements | Upstream Source | Install in Magpie |
| --- | --- | --- | --- | --- |
| [`zen-free`](packages/zen-free) | `opencode-zen-free` | Multi-account pool, per-account Magpie IP proxy selection, one-click batch generation from Magpie's saved proxy list, live proxy status + `sync-proxies` card action, per-account session isolation | [`magpie-community/plugins/packages/zen-free`](https://github.com/magpie-community/plugins/tree/main/packages/zen-free) (`0.1.35` @ `b2116249fa`) · [UPSTREAM.md](packages/zen-free/UPSTREAM.md) | `magpie plugin add github:tipona666/plugins#pkg-zen-free` |

## Installation (`pkg-<name>` Branches)

Magpie's `github:<owner>/<repo>[#ref]` installer loads `package.json` from the repository branch root.
To keep a clean monorepo under `packages/<name>` on `main` **and** support zero-setup installation directly from GitHub without publishing to npm:

- Every package under `packages/<name>` is automatically synced to a root-level distribution branch named `pkg-<name>` (e.g. `pkg-zen-free`).
- Install or update directly in Magpie:
  ```sh
  magpie plugin add github:tipona666/plugins#pkg-zen-free
  magpie plugin login opencode-zen-free
  ```
- In the Magpie desktop UI: **Plugins → Add plugin** → enter `github:tipona666/plugins#pkg-zen-free`.

> Note: If you previously installed the single-account `@magpie-community/opencode-zen-free-auth`, remove or disable it (or prefer `@tipona666/opencode-zen-free-auth` for `opencode-zen-free`).

## Maintaining & Tracking Upstream

- Run all package tests:
  ```sh
  bun test packages/
  ```
- Check upstream commits for all forked packages (reads `packages/*/package.json`'s `"upstream"` field via `gh`):
  ```sh
  bash scripts/check-upstream.sh
  ```
- Manually sync local `pkg-<name>` distribution branches (also runs automatically on push to `main` via GitHub Actions):
  ```sh
  bash scripts/sync-pkg-branch.sh
  ```

## Adding Future Plugins

1. Add a new folder under `packages/<name>/` with a valid `package.json`.
2. If forked from an upstream repository, add an `"upstream"` object to `packages/<name>/package.json` (`repository`, `directory`, `package`, `version`, `commit`, `syncedAt`) and a `packages/<name>/UPSTREAM.md`.
3. Update the table above and push to `main` — GitHub Actions will automatically test and publish the `pkg-<name>` branch.

## License

[MIT](./LICENSE)
