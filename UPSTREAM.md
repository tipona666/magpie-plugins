# 上游仓库追踪说明（`zen-free`）

本插件基于 Magpie 社区官方 `zen-free` 插件二开，新增多账号池与 Magpie IP 代理绑定功能。

## 上游信息

- **上游仓库**：https://github.com/magpie-community/plugins
- **上游目录**：`packages/zen-free`
- **直达链接**：https://github.com/magpie-community/plugins/tree/main/packages/zen-free
- **上游包名**：`@magpie-community/opencode-zen-free-auth`
- **基准版本**：`0.1.35`
- **基准 Commit**：`b2116249fa2b843a919626d4f7477f96e194b24f`（`2026-12-09`，`zen-free: every tool not OpenCode's own goes under a hashed name (#2233)`）
- **最近同步日期**：`2026-12-11`

## 二开改动清单（合并上游时需保留）

| 文件 | 状态 | 说明 |
| --- | --- | --- |
| `magpie-proxies.mjs` | 新增 | 读取 Magpie `settings.json` 代理列表、写入/解绑 `providers.json` 的 `accountProxies`（`bindAccountProxies`/`unbindAccountProxies`）、账号增删持久化（`persistExtraAccounts`/`removeAccountsFromMagpie`）、账号命名与去重（`sameZenFreeAccount`，含 Clash 固定槽位匹配）、批量代理账号同步（`syncProxyAccounts`），以及外部文件/字符串代理多格式解析与导入。 |
| `clash-subscriptions.mjs` | 新增 | 纯 JS 的 Clash 订阅解析（YAML/Base64/JSON，仅提取 HTTP/HTTPS/SOCKS5 节点）、`Subscription-Userinfo` 过期时间与流量解析、关键词/正则节点过滤、基于 `node:net`/`node:tls` 的真实 HTTP/SOCKS5 节点测活、多订阅持久化（`zen-free-subscriptions.json` `0600`）、带 `[订阅名]` 分组前缀的固定槽位原地轮转、订阅扩缩容/改名/一键删除（`updateClashSubscriptionSettings`/`deleteClashSubscription`）与定期自动刷新调度。 |
| `clash-sync.mjs`、`clash-sync.test.mjs` | 新增 | 将订阅定义放入主槽位的私有凭据字段，接入 Magpie 原生加密登录信息备份/同步；旧订阅自动迁移、接收端重新测活、跨设备本地文件订阅恢复，以及配置变更与删除回归。 |
| `subscription-logs.mjs`、`subscription-logs.test.mjs` | 新增 | 最近 24 小时订阅轮询/刷新/轮转/重试日志、并发安全写入与清理、凭据脱敏和错误不影响调度。 |
| `page-service.mjs`、`page-service.test.mjs`、`zen-dashboard.html`、`zen-dashboard.js` | 修改 | 用量面板增加订阅日志，提供搜索、操作/结果筛选、分页和节点/槽位变更详情。 |
| `provider.mjs` | 修改 | 移除 `auth.single: true`；新增五种免密钥登录/管理方式（单选代理 + 按代理列表一键批量生成 + 从外部文件/文本直接导入 + 从 Clash 订阅链接导入 + 按订阅分组管理 Clash 订阅）；新增原生 `auth.import` / `auth.importFrom(s)`、`auth.same`、卡片实时代理/订阅到期与流量展示及按订阅作用域的 `rotate-clash` / `refresh-clash` / `remove-clash`（带原生确认弹窗）/ `sync-proxies` 卡片操作；新增多账号共享模型发现协调器（`discoverForAccount`）；按账号作用域隔离 `sessionID`。 |
| `package.json` | 修改 | 包名改为 `@superhuangzy/opencode-zen-free-auth`，版本号 `0.21.0`，在 `files` 中加入 `magpie-proxies.mjs`、`clash-subscriptions.mjs` 与 `UPSTREAM.md`，并补充 `upstream` 溯源字段。 |
| `keyless.test.mjs` | 修改 | 适配多账号免密钥登录方式的断言（无 `single: true`，五种 `keyless` 登录/管理方式与 `auth.import` 导出）。 |
| `multi-account.test.mjs` | 新增 | 覆盖多账号、单选/批量代理绑定、外部文件/字符串解析与导入、原生 `auth.import`、多账号共享模型发现、卡片同步、凭据脱敏与按账号会话隔离的单元测试。 |
| `clash-subscriptions.test.mjs` | 新增 | 覆盖 Clash YAML/Base64/JSON 解析、过期时间与流量解析、节点过滤、真实 HTTP/SOCKS5 代理测活、多订阅固定槽位原地轮转、卡片到期/流量展示与定期调度的单元测试。 |
| `README.md` | 修改 | 补充中文说明、多账号与代理绑定、外部代理导入格式、Clash 订阅节点轮转、多账号模型发现优化及上游来源标注。 |
| `models.mjs`、`stream.mjs`、`tool-response.mjs`、`opencode.mjs`、`opencode2.mjs`、`index.mjs` | 未改动 | 与上游 `b2116249fa2b843a919626d4f7477f96e194b24f` 保持完全一致，便于直接覆盖升级。 |

## 如何检查与回归合并上游变更

1. 在仓库根目录一键检查上游状态：
   ```sh
   bash scripts/check-upstream.sh
   ```
2. 查看基准 Commit 之后上游 `packages/zen-free` 的提交记录：
   ```sh
   gh api 'repos/magpie-community/plugins/commits?path=packages/zen-free&since=2026-12-09T08:12:23Z' \
     --jq '.[] | "\(.sha[0:10]) \(.commit.committer.date) \(.commit.message | split("\n")[0])"'
   ```
3. 查看具体改动补丁：
   ```sh
   gh api repos/magpie-community/plugins/compare/b2116249fa2b843a919626d4f7477f96e194b24f...main \
     --jq '.files[] | select(.filename | startswith("packages/zen-free/")) | {filename, status, patch}'
   ```
4. 合并方式建议：
   - 未改动的文件（`models.mjs`、`stream.mjs`、`tool-response.mjs`、`opencode2.mjs` 等）可直接同步上游最新版本；
   - `provider.mjs` 重点保留 `auth` 区块与 `sessionID` 账号作用域参数，按需合入上游的协议/请求头/工具兼容修复；
   - 更新 `package.json` 的 `upstream.commit` / `upstream.version` 与本文件后运行 `bun test` 验证，推送 `main` 即可由 CI 自动更新 `pkg-zen-free` 分支。
