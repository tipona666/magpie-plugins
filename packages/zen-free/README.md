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
3. **Magpie IP 代理绑定 + 外部文件/文本导入 + Clash 订阅分组轮转管理（六种入口 + 原生文件导入）**
   - **方式 1：选择代理新增账号**：动态读取 Magpie `settings.json` 中已保存的代理列表（支持 HTTP/HTTPS/SOCKS5/SSH 与代理分组），同时支持「直连（direct）」「跟随供应商 / 全局代理」「自定义代理地址」，支持自定义或按代理名自动命名，并自动写入 Magpie 的 `providers.json`（`accountProxies`）。
   - **方式 2：按 Magpie 代理列表一键批量生成账号**：读取 `settings.json` 中保存的代理列表，按所选范围（全部代理 / 仅独立代理 / 额外附带 1 个直连账号）一次性生成对应账号并绑定 `@<proxyId>`。支持幂等重复执行，不会覆盖你在 Magpie 界面中手动改过的代理绑定。
   - **方式 3：从外部文件或文本批量导入代理（不写入 Magpie 全局代理）**：无需在 Magpie「设置 → 代理」中全局配置，直接输入本地代理文件路径（支持 `~/`、`.txt`/`.json`/`.csv`）或粘贴代理字符串，自动为每条代理创建账号并直接绑定到 `providers.json` 的 `accountProxies`，完全不修改 `settings.json` 的全局代理列表。
   - **方式 4：从 Clash 订阅链接导入（解析 HTTP/SOCKS5 节点 · 到期展示 · 定期轮转）**：
     - 支持同时管理多个 Clash 订阅链接（`http(s)://...` 或本地 `.yaml`/`.yml` 文件），兼容 Clash YAML（块级与行内 `{...}`）、Base64 订阅与 JSON 格式，**无需外部 mihomo 内核**，自动提取其中的 `http` / `https` / `socks5` / `socks5h` 节点并跳过其他加密协议节点。
     - 自动解析 `Subscription-Userinfo` 响应头（以及节点名中的到期日期兜底），在账号卡片上直接展示 **订阅到期时间（`until` 与状态行 `到期 YYYY-MM-DD`）**、**剩余流量** 与 **订阅流量进度条**，订阅到期时醒目提示。
     - 支持按关键词/正则过滤节点（如 `US|JP -香港`，自动排除「剩余流量 / 套餐到期 / 官网」等提示伪节点），并对候选节点并发实测 `opencode.ai` 连通性与延迟，仅采用可用节点按延迟从低到高排序。
     - **固定槽位 + 分组命名 + 严格一节点一账号 + 原地定期轮转**：按设定的最大槽位数（默认 `10`，上限 `50`）与当前可用节点数取较小值创建带订阅分组前缀的账号（如 `[订阅A] #01` ~ `#10`），**严格保证一个节点只绑定一个账号（不重复分配）**；当订阅刷新发现可用节点减少时自动裁剪多余槽位，后续节点增加或调大最大槽位数时再按新上限自动补建；按设定间隔（默认每 `60` 分钟轮转一次节点、每 `6` 小时自动刷新订阅与测活）原地更新 `providers.json` 代理绑定与账号会话作用域，Magpie 网关下次请求即时生效；探活失败的槽位会暂停并退出请求/轮转，退避重试成功后再按原位置恢复。
   - **方式 5：管理已导入的 Clash 订阅（按订阅分组查看 / 扩缩槽位 / 轮转刷新 / 删除）**：
     - 一览全部已保存订阅的到期时间、剩余流量、可用节点数、槽位数与轮转周期。
     - 支持对**单个订阅**在线修改名称（同步重命名全部槽位并迁移 `providers.json`）、调整固定槽位数（调大自动补建、调小自动裁剪多余槽位并解绑代理）、修改过滤词或轮转间隔、单独轮转/刷新测活，以及**一键删除整个订阅及其全部槽位账号**。
   - **Magpie 原生「从文件导入账号…」与 CLI 导入**：实现了 `auth.import`，可直接在 Magpie 桌面端/Web 端账号菜单点击「从文件导入账号…」（支持选 `.txt`/`.json` 文件或多行文本框粘贴），或使用命令 `magpie accounts import opencode-zen-free <代理文件> --yes`。
4. **实时代理展示、按订阅级卡片操作与凭据安全**
   - 每个账号行实时显示当前在 Magpie 中生效的代理名称、脱敏地址或 Clash 订阅节点与延迟（如 `OpenCode Zen Free · 订阅A · US-01 (180ms) · 可用 24/30 · 到期 2027-01-25`）。
   - 在 Clash 订阅槽位卡片上提供按订阅作用域的快捷按钮：**立即轮转本订阅节点**（`rotate-clash`）、**刷新本订阅并测活**（`refresh-clash`）、**删除本订阅及全部槽位**（`remove-clash`，带 Magpie 原生二次确认弹窗），以及 **同步 Magpie 代理账号**（`sync-proxies`）。轮转只处理未暂停的槽位，暂停槽位保持原节点等待重试成功。
   - 严格保护凭据安全：代理用户名/密码、SSH 私钥与 Clash 订阅链接（含 token）绝不写入 `plugin-auth.json`、卡片展示或错误提示；完整代理地址仅以 `0600` 权限写入 `providers.json`，订阅配置仅以 `0600` 权限保存在 `zen-free-subscriptions.json`，完全不触碰 `settings.json`。
5. **出口 IP 去重（槽位 = 额度，不是节点）**
   - Zen 免费额度按出口 IP 计：同一个 Clash 订阅里多个节点经常共用一个出口地址，按节点建 10 个槽位实际只有 2~3 份额度。测活后会自动探测每个节点的出口 IP（`cloudflare.com/cdn-cgi/trace` 等），**同一出口 IP 只保留延迟最低的一个节点占槽位**，其余节点仍留在订阅里、供后续轮转使用。
   - 槽位卡片与体检报告会显示 `出口 1.2.3.4`；槽位数量会自动收敛到独立出口 IP 的数量，并在体检报告中提示「可用出口 IP 不足」。
   - 出口 IP 探测失败不会误杀节点：拿不到地址的节点各自保留一个槽位，只做健康排序。测活后每个可用节点会多一次出口 IP 请求；不想承担这次请求时，可用插件选项 `disableExitIpProbe: true` 关闭（槽位恢复为按节点计算）。
6. **429 冷却记录（只记录与展示，不参与调度）**
   - 请求返回 429 时，按账号槽位记录命中次数与恢复时间（优先 `Retry-After`，否则按免费额度规则记为下一个 `00:00 UTC`），写在 `zen-free-health.json`（`0600`）。
   - 卡片上直接显示 `429 cooldown until 05:00 UTC (42m left)`；下一次成功请求会提前解除冷却。
   - **它不会暂停账号、不会删除槽位、也不会改变轮转选择**：Magpie 仍可能把请求发给冷却中的账号，真正的 429 故障转移仍由 Magpie 完成；插件只负责记忆和展示。
7. **探活重试 + 失败暂停（暂停期间不参与任何请求或轮转）**
   - 测活不再一次定生死：连接级快速失败与 HTTP 5xx 会隔 `600ms` 再试一次；超时、4xx/429 不重试（重试只会让死节点再等一个超时）。每次结果带 `probeAttempts`。
   - 重试后仍失败：该槽位标记为 `paused`，账号从 Magpie 临时移除（`plugin-auth.json` 与 `providers.json` 的绑定一并清掉），因此恢复前**不会被 Magpie 选中，也不会参与轮转**；槽位号、账号名、`slotKey`、节点全部保留。
   - 暂停槽位按 `1m → 2m → 5m → 10m → 20m → 30m → 60m` 退避重试（每次探活同样带一次快速重试）；成功即按原槽位号、原名、原节点恢复，不影响其他槽位；刷新订阅时也会顺带重试全部暂停节点。
   - 槽位 1 是插件自身的账号，永不暂停：它的节点死了会直接改绑到可用节点，避免整个插件失效。零可用节点（多半是本地断网）时本轮不暂停任何账号，只记录 `lastError`，等下一轮。
   - 出口 IP 冲突保护：暂停节点恢复时若出口 IP 已被在用槽位占用，则继续暂停，避免两份额度被算成一份。
8. **免费代理池（公开列表 → 测活 → 按出口 IP 建号 → 定时重建）**
   - 内置 19 个公开代理源（快速列表 7 个 + 每日列表 12 个，`ProxyScraper` / `monosans` / `prxchk` / `TheSpeedX` / `vakhov` / `Anonym0usWork1221` 等），自动解析 `host:port` 与 `scheme://`、`socks4` 按 SOCKS5 处理。
   - 源级断路器：连续失败 3 次降级、5 次禁用 30 分钟，状态存在 `zen-free-sources.json`（`0600`），不再每次重建都撞死源。
   - 取候选 → 并发测活（连通 Zen `/models`）→ 按出口 IP 去重 → 只建可用槽位，账号命名为 `[Free] #01`…，并记录在 `zen-free-free-pool.json`，卡片上的「重建免费代理池」可按上次的源范围与槽位数重建，节点变少时自动释放多余槽位。
   - **定时重建（默认每 6 小时）**：到期自动重新拉源、重新测活，把已经死掉的节点和槽位删掉、换上新抓到的可用节点；重建间隔在创建时填写（`0` = 仅手动）。重建失败不会动现有槽位，只在 `zen-free-free-pool.json` 记下 `lastError` 与 `lastAttemptAt`，并把下一次尝试推迟一个间隔，避免源全挂时每 60 秒重试。
   - 账号卡片上会显示池概况：`Free pool 3/5 · 3 egress · rebuilt 2h ago · next rebuild in 4h`；没有被可选插件选项 `disableFreePoolScheduler: true` 关掉时，宿主 60 秒的心跳会检查一次是否到期。
   - **定位是兜底**：公共免费代理的 IP 常已被耗尽，默认只建 5 个、上限 20 个，随时可用 Clash 订阅或付费代理替换。
8. **体检报告（离线，一条命令/一张卡片）**
   - 卡片动作「体检报告」与 CLI（`node scripts/zen-doctor.mjs --dir <Magpie 配置目录> [--json] [--zh]`）输出同一份报告：订阅到期/流量、槽位与可用节点、独立出口 IP、被多个节点共用的出口地址、探活失败被暂停的槽位、429 冷却中的槽位、过期未刷新的订阅。
   - 免费池有独立一段（即使一个 Clash 订阅都没导入）：`槽位 3/5 · 独立出口 3 · 源 6/7 可用 · 2h 前重建 · 每 6h 重建（4h 后）`，并覆盖 `free-pool-empty` / `free-pool-shrunk` / `free-pool-error` / `free-pool-stale` / `free-pool-sources-down` / `free-pool-sources-disabled` 六种问题。
   - 只读本地状态文件，不开任何 socket；发现问题时 CLI 以退出码 1 结束，方便 cron/CI 巡检。

### 外部导入支持的代理格式

支持以下任意格式混排（空行及 `#`、`//` 开头注释自动忽略，支持重复导入幂等去重）：

- 标准 URL：`http://1.2.3.4:8080`、`https://user:pass@1.2.3.4:8443`、`socks5://user:pass@1.2.3.4:1080`、`socks5h://...`、`direct`
- 带自定义账号名：`美国节点1=http://user:pass@1.2.3.4:8080`、`美国节点1|http://...`、`美国节点1\thttp://...`、`美国节点1,http://...`（自动跳过 CSV 表头）、`美国节点1 http://...`、`http://1.2.3.4:8080#美国节点1`、`http://1.2.3.4:8080 # 美国节点1`
- 常见四段简写：`1.2.3.4:8080`、`1.2.3.4:8080:user:pass`、`socks5://1.2.3.4:1080:user:pass`（密码含 `=` 等特殊字符自动转义）
- 单行多条：逗号 `,`、分号 `;` 或空格分隔的多个代理地址
- JSON：字符串数组 `["http://..."]`、对象数组 `[{"name":"US-1","url":"http://...","user":"u","pass":"p"}]`（也支持 `host`+`port`+`protocol`）或 `{"proxies":[...]}`

> 注：`ssh://` 代理与代理分组需依赖 Magpie 本地配置，请通过「设置 → 代理」添加后使用方式 1 或方式 2 绑定。

### 插件状态文件（均在 Magpie 配置目录，`0600`）

| 文件 | 内容 |
| --- | --- |
| `zen-free-subscriptions.json` | Clash 订阅、槽位、暂停状态与节点（含出口 IP） |
| `zen-free-health.json` | 每个槽位的 429 次数与冷却截止时间 |
| `zen-free-free-pool.json` | 免费代理池的源范围、槽位、自动重建间隔、上次结果与失败原因 |
| `zen-free-sources.json` | 公开代理源的连续失败次数与禁用冷却 |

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
   - **免费代理池（公开列表 → 测活 → 按出口 IP 建号）**：选择快速列表或全部列表、槽位数与自动重建间隔（默认 360 分钟，0 = 仅手动），自动拉取、测活、去重后建立 `[Free] #01`… 账号；卡片上可用「重建免费代理池」立即重建。仅供兜底，默认 5 个。
   - 账号卡片上的 **「体检报告」** 汇总订阅、槽位、独立出口 IP、共用出口地址、暂停槽位与 429 冷却。
   - 也可直接在 OpenCode Zen Free 的菜单中点击 **「从文件导入账号…」**，选择 `.txt`/`.json` 文件或在多行文本框中粘贴代理列表。
4. 后续也可随时在 Magpie 原生的 **供应商 → OpenCode Zen Free → 高级 → 代理** 中查看或调整任意账号的代理。
5. 如在 Agent 中看不到 `OpenCode Zen Free` 的模型，请检查 **路由（Routing）** 中是否被某个勾选了「隐藏成员模型 / 仅以路由分组列出」的分组纳管。

## 行为边界（以代码为准）

| 场景 | 实际行为 |
| --- | --- |
| 槽位与账号 | 一个槽位 = 一个 Magpie 账号 = 一份出口 IP 额度；同出口 IP 的节点只保留一个，其余节点留在订阅里供后续轮转 |
| 请求失败 | 插件不拦截、不重试、不记录；请求直接失败（或由 Magpie 自己的 429 故障转移处理） |
| 429 | 只写 `zen-free-health.json`（`Retry-After`，否则下一个 `00:00 UTC`）；成功请求清除；不暂停、不删除、不影响轮转 |
| 探活失败 | 快速连接错误/5xx 隔 `600ms` 重试一次；超时、4xx/429 不重试；仍失败则该槽位 `paused`，账号从 Magpie 移除，不再被选中或轮转 |
| 暂停恢复 | 按 `1m/2m/5m/10m/20m/30m/60m` 退避重试；成功按原槽位号/名/节点恢复；出口 IP 已被其他在用槽位占用时继续暂停 |
| 零可用节点 | 视为本地网络/探测故障，本轮不暂停任何账号，只记 `lastError`，等下一轮刷新或重试 |
| 槽位 1 | 插件自身账号，永不暂停；节点死亡时直接改绑可用节点 |
| 删除账号的唯一路径 | 导入/刷新节点变少、调小槽位数、删除订阅、免费池重建缩容；暂停不是删除，暂停槽位元数据保留 |
| 轮转 | 只用缓存里 `healthy` 的节点，不发探活；跳过暂停槽位；节点死亡只能靠刷新/重试发现 |
| 免费池 | 独立于订阅：定时重建时杀掉死节点/死源并补新；重建失败保留现有槽位并退避一个间隔 |
| 体检 | 只读本地状态文件，不开 socket；退出码 `0` 无问题、`1` 有问题、`2` 读取失败 |

## 保留的上游核心能力

完整保留上游 `@magpie-community/opencode-zen-free-auth@0.1.35` 的全部协议与兼容性处理：

- 自动按模型原生协议路由至 `https://opencode.ai/inference/openai/v1`（Chat Completions / Responses）与 `https://opencode.ai/inference/anthropic/v1`（Anthropic Messages）。
- 动态发现 Zen 免费模型列表、上下文窗口与思考档位，离线时回退到内置快照并过滤已下线模型。
- 完整保留 OpenCode 2.2.5+ 请求头仿真、非 OpenCode 工具名哈希映射（`fn_<sha256前12位>`）与回包还原、`<env>` 环境块注入以及流式截断保护。
- 保留无参数 `authorize()` 调用的向后兼容（返回 `{ type: "success", key: "public" }`），兼容 OpenCode 宿主。

## 本地开发与测试

```sh
bun test

# 离线体检（读取 Magpie 配置目录里的插件状态文件）
node scripts/zen-doctor.mjs --dir ~/.config/magpie --zh
node scripts/zen-doctor.mjs --json
```

## 开源协议

[MIT](./LICENSE)
