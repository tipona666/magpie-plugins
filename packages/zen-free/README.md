# OpenCode Zen Free（多账号 & Magpie IP 代理绑定版）

基于社区版 `zen-free` 插件二开，为 [Magpie](https://usemagpie.ai) 和 [OpenCode](https://opencode.ai) 提供 OpenCode Zen 免费模型接入，并新增**多账号池**与 **Magpie IP 代理绑定**能力（支持单选代理或按 Magpie 代理列表一键批量生成账号）。

- **Provider ID**：`opencode-zen-free`
- **上游仓库**：[`magpie-community/plugins/packages/zen-free`](https://github.com/magpie-community/plugins/tree/main/packages/zen-free)（`@magpie-community/opencode-zen-free-auth@0.1.35`，Commit `b2116249fa2b843a919626d4f7477f96e194b24f`）
- **上游追踪与差异说明**：详见 [UPSTREAM.md](./UPSTREAM.md)

## 相对上游的新增特性

1. **多账号池与会话隔离**
   - 移除上游的 `auth.single: true` 限制，支持在 Magpie 中维护多个 `opencode-zen-free` 账号，配合 Magpie 的轮询/负载均衡、单账号并发（默认 `maxConcurrency: 2`）与 429 自动故障转移，突破单 IP 频控。
   - 按账号作用域隔离生成的 `x-opencode-session` 与链路追踪头（`b3` / `traceparent`），防止一个 IP 触发 429 后故障转移到下一个 IP 时复用被限流的会话 ID。
2. **多账号共享模型发现优化（解决 20+ 代理账号并发超时）**
   - Zen Free 的模型列表为公开目录、所有账号一致。当 Magpie 并发查询 20+ 个代理账号时，插件会自动协调为一次共享探测（错峰并发探测 + 跨健康代理自动故障转移 + 记忆上次健康代理优先直通 + 60 秒共享缓存），不再为每个账号各自拉取 3 个接口（避免并发下载约 6.9 MB 的 `models.dev/api.json` 导致慢代理集体 `context deadline exceeded`）。
   - 坏代理毫秒级中断并切换下一节点；正常节点拿到 `/models` 后对辅助元数据设有短宽限期与缓存；即使全部代理失联也有硬时间预算（`8.5s`）安全回退到离线列表，远低于 Magpie 的 15 秒超时线。
3. **Magpie IP 代理绑定 + 外部文件/文本导入 + Clash 订阅分组轮转管理（五种入口 + 原生文件导入）**
   - **方式 1：选择代理新增账号**：动态读取 Magpie `settings.json` 中已保存的代理列表（支持 HTTP/HTTPS/SOCKS5/SSH 与代理分组），同时支持「直连（direct）」「跟随供应商 / 全局代理」「自定义代理地址」，支持自定义或按代理名自动命名，并自动写入 Magpie 的 `providers.json`（`accountProxies`）。
   - **方式 2：按 Magpie 代理列表一键批量生成账号**：读取 `settings.json` 中保存的代理列表，按所选范围（全部代理 / 仅独立代理 / 额外附带 1 个直连账号）一次性生成对应账号并绑定 `@<proxyId>`。支持幂等重复执行，不会覆盖你在 Magpie 界面中手动改过的代理绑定。
   - **方式 3：从外部文件或文本批量导入代理（不写入 Magpie 全局代理）**：无需在 Magpie「设置 → 代理」中全局配置，直接输入本地代理文件路径（支持 `~/`、`.txt`/`.json`/`.csv`）或粘贴代理字符串，自动为每条代理创建账号并直接绑定到 `providers.json` 的 `accountProxies`，完全不修改 `settings.json` 的全局代理列表。
   - **方式 4：从 Clash 订阅链接导入（解析 HTTP/SOCKS5 节点 · 到期展示 · 定期轮转）**：
     - 支持同时管理多个 Clash 订阅链接（`http(s)://...` 或本地 `.yaml`/`.yml` 文件），兼容 Clash YAML（块级与行内 `{...}`）、Base64 订阅与 JSON 格式，**无需外部 mihomo 内核**，自动提取其中的 `http` / `https` / `socks5` / `socks5h` 节点并跳过其他加密协议节点。
     - 自动解析 `Subscription-Userinfo` 响应头（以及节点名中的到期日期兜底），在账号卡片上直接展示 **订阅到期时间（`until` 与状态行 `到期 YYYY-MM-DD`）**、**剩余流量** 与 **订阅流量进度条**，订阅到期时醒目提示。
     - 支持按关键词/正则过滤节点（如 `US|JP -香港`，自动排除「剩余流量 / 套餐到期 / 官网」等提示伪节点），并对候选节点并发实测 `opencode.ai` 连通性与延迟，仅采用可用节点按延迟从低到高排序。
     - **固定槽位 + 分组命名 + 严格一节点一账号 + 原地定期轮转**：按设定的最大槽位数（默认 `10`，上限 `50`）与当前可用节点数取较小值创建带订阅分组前缀的账号（如 `[订阅A] #01` ~ `#10`），**严格保证一个节点只绑定一个账号（不重复分配）**；当订阅刷新发现可用节点减少时自动裁剪多余槽位，后续节点增加或调大最大槽位数时再按新上限自动补建；按设定间隔（默认每 `60` 分钟轮转一次节点、每 `6` 小时自动刷新订阅与测活）原地更新 `providers.json` 代理绑定与账号会话作用域，Magpie 网关下次请求即时生效。
   - **方式 5：管理已导入的 Clash 订阅（按订阅分组查看 / 扩缩槽位 / 轮转刷新 / 删除）**：
     - 一览全部已保存订阅的到期时间、剩余流量、可用节点数、槽位数与轮转周期。
     - 支持对**单个订阅**在线修改名称（同步重命名全部槽位并迁移 `providers.json`）、调整固定槽位数（调大自动补建、调小自动裁剪多余槽位并解绑代理）、修改过滤词或轮转间隔、单独轮转/刷新测活，以及**一键删除整个订阅及其全部槽位账号**。
   - **Magpie 原生「从文件导入账号…」与 CLI 导入**：实现了 `auth.import`，可直接在 Magpie 桌面端/Web 端账号菜单点击「从文件导入账号…」（支持选 `.txt`/`.json` 文件或多行文本框粘贴），或使用命令 `magpie accounts import opencode-zen-free <代理文件> --yes`。
4. **实时代理展示、按订阅级卡片操作与凭据安全**
   - 每个账号行实时显示当前在 Magpie 中生效的代理名称、脱敏地址或 Clash 订阅节点与延迟（如 `OpenCode Zen Free · 订阅A · US-01 (180ms) · 可用 24/30 · 到期 2027-01-25`）。
   - 在 Clash 订阅槽位卡片上提供按订阅作用域的快捷按钮：**立即轮转本订阅节点**（`rotate-clash`）、**刷新本订阅并测活**（`refresh-clash`）、**删除本订阅及全部槽位**（`remove-clash`，带 Magpie 原生二次确认弹窗），以及 **同步 Magpie 代理账号**（`sync-proxies`）。
   - 严格保护凭据安全：代理用户名/密码、SSH 私钥与 Clash 订阅链接（含 token）绝不写入 `plugin-auth.json`、卡片展示或错误提示；完整代理地址仅以 `0600` 权限写入 `providers.json`，订阅配置仅以 `0600` 权限保存在 `zen-free-subscriptions.json`，完全不触碰 `settings.json`。

### 外部导入支持的代理格式

支持以下任意格式混排（空行及 `#`、`//` 开头注释自动忽略，支持重复导入幂等去重）：

- 标准 URL：`http://1.2.3.4:8080`、`https://user:pass@1.2.3.4:8443`、`socks5://user:pass@1.2.3.4:1080`、`socks5h://...`、`direct`
- 带自定义账号名：`美国节点1=http://user:pass@1.2.3.4:8080`、`美国节点1|http://...`、`美国节点1\thttp://...`、`美国节点1,http://...`（自动跳过 CSV 表头）、`美国节点1 http://...`、`http://1.2.3.4:8080#美国节点1`、`http://1.2.3.4:8080 # 美国节点1`
- 常见四段简写：`1.2.3.4:8080`、`1.2.3.4:8080:user:pass`、`socks5://1.2.3.4:1080:user:pass`（密码含 `=` 等特殊字符自动转义）
- 单行多条：逗号 `,`、分号 `;` 或空格分隔的多个代理地址
- JSON：字符串数组 `["http://..."]`、对象数组 `[{"name":"US-1","url":"http://...","user":"u","pass":"p"}]`（也支持 `host`+`port`+`protocol`）或 `{"proxies":[...]}`

> 注：`ssh://` 代理与代理分组需依赖 Magpie 本地配置，请通过「设置 → 代理」添加后使用方式 1 或方式 2 绑定。

## 在 Magpie 中安装使用

如果此前安装过单账号版 `@magpie-community/opencode-zen-free-auth`，请先在 Magpie 中禁用或卸载它，然后执行：

```sh
# 从 GitHub 直接安装
magpie plugin add github:tipona666/magpie-plugins#pkg-zen-free

# 交互式添加账号（单选代理 / 按 Magpie 代理批量生成 / 从外部文件或文本导入）
magpie plugin login opencode-zen-free

# 或直接使用 Magpie 原生命令从外部代理文件批量导入（不修改全局代理）
magpie accounts import opencode-zen-free ~/proxies.txt --yes
```

或在 Magpie 桌面端操作：
1. 在 **插件（Plugins）→ 发现（Discover）**（保持搜索框为空）滚动到底部 **「已有想装的？」**，输入 `github:tipona666/magpie-plugins#pkg-zen-free` 安装。
2. 如需绑定全局代理，先在 **设置（Settings）→ 代理（Proxies）** 中添加 IP 代理；如不想写入全局代理，可直接跳过此步。
3. 在 **供应商（Providers）→ 添加 / 添加另一个账号** 中选择 `OpenCode Zen Free`：
   - **选择代理新增账号**：挑选单个 Magpie 代理 / 直连 / 跟随 / 自定义代理地址并设置账号名。
   - **根据 Magpie 代理列表一键批量生成账号**：按当前 Magpie 全局代理列表一键生成并绑定全部账号。
   - **从外部文件或文本批量导入代理（不写入全局代理）**：输入本地文件路径或直接粘贴代理列表即可批量建号。
   - **从 Clash 订阅链接导入（解析 HTTP/SOCKS5 节点 · 到期展示 · 定期轮转）**：输入 Clash 订阅链接（或本地 `.yaml`）、固定槽位数、节点过滤词与自动轮转间隔，自动测活建号并在卡片上展示订阅到期时间、流量与快捷操作按钮。
   - **管理已导入的 Clash 订阅（按订阅分组查看 / 扩缩槽位 / 轮转刷新 / 删除）**：统一查看所有已导入订阅的状态，按单个订阅改名、调整槽位扩缩容、轮转刷新或一键删除整组账号。
   - 也可直接在 OpenCode Zen Free 的菜单中点击 **「从文件导入账号…」**，选择 `.txt`/`.json` 文件或在多行文本框中粘贴代理列表。
4. 后续也可随时在 Magpie 原生的 **供应商 → OpenCode Zen Free → 高级 → 代理** 中查看或调整任意账号的代理。
5. 如在 Agent 中看不到 `OpenCode Zen Free` 的模型，请检查 **路由（Routing）** 中是否被某个勾选了「隐藏成员模型 / 仅以路由分组列出」的分组纳管。

## 保留的上游核心能力

完整保留上游 `@magpie-community/opencode-zen-free-auth@0.1.35` 的全部协议与兼容性处理：

- 自动按模型原生协议路由至 `https://opencode.ai/inference/openai/v1`（Chat Completions / Responses）与 `https://opencode.ai/inference/anthropic/v1`（Anthropic Messages）。
- 动态发现 Zen 免费模型列表、上下文窗口与思考档位，离线时回退到内置快照并过滤已下线模型。
- 完整保留 OpenCode 2.2.5+ 请求头仿真、非 OpenCode 工具名哈希映射（`fn_<sha256前12位>`）与回包还原、`<env>` 环境块注入以及流式截断保护。
- 保留无参数 `authorize()` 调用的向后兼容（返回 `{ type: "success", key: "public" }`），兼容 OpenCode 宿主。

## 本地开发与测试

```sh
bun test
```

## 开源协议

[MIT](./LICENSE)
