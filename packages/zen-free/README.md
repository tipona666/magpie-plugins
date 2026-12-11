# OpenCode Zen Free (Multi-Account & Magpie Proxy Binding)

OpenCode Zen's free models in [magpie](https://usemagpie.ai) and [OpenCode](https://opencode.ai), extended with **multi-account pooling** and **Magpie IP proxy binding** (manual selection or one-click batch generation from Magpie's saved proxy list).

- **Provider ID**: `opencode-zen-free`
- **Upstream Source**: [`magpie-community/plugins/packages/zen-free`](https://github.com/magpie-community/plugins/tree/main/packages/zen-free) (`@magpie-community/opencode-zen-free-auth@0.1.35`, commit `b2116249fa2b843a919626d4f7477f96e194b24f`) — see [UPSTREAM.md](./UPSTREAM.md) for full upstream tracking and sync commands.

## Features Added Over Upstream

1. **Multi-Account Support**:
   - Removes `auth.single: true`, enabling multiple `opencode-zen-free` accounts in Magpie's account pool with automatic rotation, concurrency scaling (`maxConcurrency: 2` per account), and 429 failover across IPs.
   - Isolates generated `x-opencode-session` / trace IDs per account so a failover from one IP proxy to another does not reuse the rate-limited IP's session ID.
2. **Magpie IP Proxy Binding (Two Modes)**:
   - **Select Proxy per Account**: Dynamically reads Magpie's saved proxies from `settings.json` (plus Direct, Follow provider/global proxy, and Custom proxy URL) and writes the per-account binding directly into Magpie's `providers.json` (`accountProxies`).
   - **Batch Generate from Magpie Proxy List**: One-click generation of an account for every saved proxy in Magpie (optionally filtering failover groups and/or adding a Direct account), automatically binding each account to `@<proxyId>` in `providers.json`. Safe and idempotent to re-run when new proxies are added in Magpie.
3. **Live Card Status & One-Click Sync Action**:
   - Displays each account's live bound proxy name right on its Magpie account row (`OpenCode Zen Free · <ProxyName>`).
   - Provides a **Sync Magpie proxies (`同步 Magpie 代理账号`)** card action to sync newly added Magpie proxies in one click.
   - Never copies proxy passwords or SSH keys into `plugin-auth.json` or prompt hints; Magpie resolves `@<proxyId>` (including HTTP/HTTPS/SOCKS5, SSH tunnels, credentials, and failover proxy groups) natively.

## Install in Magpie

First remove or disable the single-account `@magpie-community/opencode-zen-free-auth` if installed (or set this plugin as preferred for `opencode-zen-free`), then add from GitHub or local path:

```sh
# Install directly from GitHub
magpie plugin add github:tipona666/plugins#pkg-zen-free

# Sign in / add accounts interactively
magpie plugin login opencode-zen-free
```

Or in the Magpie desktop UI:
1. Open **Settings → Proxies** and add your IP proxies.
2. Open **Plugins → Add plugin** and add the repository spec.
3. Open **Providers → Add → OpenCode Zen Free** (or click **Add another OpenCode Zen Free account**):
   - Choose **选择代理新增账号** to pick a single Magpie proxy / Direct / Custom URL and optional account name.
   - Choose **根据 Magpie 代理列表一键批量生成账号** to automatically generate and bind accounts for all saved Magpie proxies.
4. Any account's proxy can also be viewed or changed later in Magpie's native **Providers → OpenCode Zen Free → Advanced → Proxy** editor.

## Upstream Behavior Preserved

All upstream protocol, model discovery, OpenCode 2.2.5+ header emulation, tool name hashing (`fn_<sha256_12>`), environment block injection, and stream/tool response guards from `@magpie-community/opencode-zen-free-auth@0.1.35` are preserved verbatim:

- Requests go to `https://opencode.ai/inference/openai/v1` (Chat Completions / Responses) and `https://opencode.ai/inference/anthropic/v1` (Anthropic Messages) using each model's native protocol.
- Free models are discovered dynamically from Zen's `/models` endpoint, `models.opencode.ai/api.json`, and OpenCode's console docs, with offline bootstrap fallback.
- Non-OpenCode tool names are deterministically mapped to `fn_<12-hex-sha256>` on the wire and mapped back to the agent's original tool names in responses.
- Bare `authorize()` calls without prompt inputs still return `{ type: "success", key: "public" }` for OpenCode compatibility.

## Development & Tests

```sh
bun test
```

## License

[MIT](./LICENSE)
